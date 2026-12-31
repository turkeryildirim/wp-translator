/**
 * The one door to translate.wordpress.org for this process.
 *
 * Every flow (queue, completer, sync, publish) paces itself, but together they
 * can exceed what the site tolerates, so they share a FIFO gate here: request
 * starts are spaced, writes go one at a time, and a 429 answered to anybody
 * makes everybody wait. A 429 is not retried here; that stays with the callers.
 * A read whose connection fails is, because nothing can be done twice by it.
 */
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'node:net';

/**
 * Node gives each address of a host 250 ms to connect before it tries the next.
 * The site is some 150 ms away and also has an IPv6 address, so on a network
 * without IPv6 one slow or lost packet was enough for "fetch failed".
 */
const CONNECT_ATTEMPT_MS = 5_000;
setDefaultAutoSelectFamilyAttemptTimeout(CONNECT_ATTEMPT_MS);

/** The longest a `Retry-After` is honoured; a server (or a tampered answer) cannot park a run for longer. */
export const MAX_RETRY_AFTER_MS = 120_000;

/** Minimum time between two request starts. */
const DEFAULT_SPACING_MS = 500;
/** The shared wait after a 429 that carries no `Retry-After`. */
const DEFAULT_LIMITER_COOLDOWN_MS = 60_000;

/** Waits before a read whose connection failed is asked again; long enough for a short network drop. */
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/** The connection could not be made or was lost before an answer. */
const CONNECTION_CODES: ReadonlySet<string> = new Set([
  'EAI_AGAIN',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/** `fetch` says only "fetch failed"; what happened is in its cause. */
function connectionCode(error: unknown): string | undefined {
  const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
  return typeof cause?.code === 'string' && CONNECTION_CODES.has(cause.code) ? cause.code : undefined;
}

/** The request was aborted before it left the gate: nothing was sent. */
export class NotSentError extends Error {
  constructor(reason?: unknown) {
    super('İstek gönderilmeden durduruldu.', { cause: reason });
    this.name = 'NotSentError';
  }
}

/** What is told about a 429. No query, header or body: nothing secret can be in it. */
export interface RateLimitEvent {
  method: string;
  path: string;
  waitMs: number;
}

/** What is told about a read that is about to be repeated. */
export interface ConnectionRetryEvent {
  path: string;
  code: string;
  waitMs: number;
}

export interface WporgFetchOptions {
  /** A POST that changes something: writes wait for each other's response. */
  write?: boolean | undefined;
  /** Called synchronously right before the real request goes out. A throw keeps it from going out. */
  onSend?: (() => void) | undefined;
  /** Times the request itself, from the moment it is sent; the wait in the gate does not count. */
  timeoutMs?: number | undefined;
  /** False: a failed connection is reported at once, for a read somebody waits for in a long row of them. */
  retry?: boolean | undefined;
}

interface Waiter {
  /** Sends the request. False when nothing went out. */
  send: () => boolean;
  drop: () => void;
}

let spacingMs = DEFAULT_SPACING_MS;
let cooldownMs = DEFAULT_LIMITER_COOLDOWN_MS;
let retryDelaysMs = DEFAULT_RETRY_DELAYS_MS;
/** Absolute times, so a caller's own backoff overlaps these waits instead of adding to them. */
let nextStart = 0;
let cooldownUntil = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let pumping = false;
const gate: Waiter[] = [];
let writing = false;
const writers: Waiter[] = [];
let listener: ((event: RateLimitEvent) => void) | undefined;
let retryListener: ((event: ConnectionRetryEvent) => void) | undefined;

/** Overrides the spacing, the default cooldown and the waits before a failed read is repeated. */
export function configureLimiter(options: {
  spacingMs?: number;
  cooldownMs?: number;
  retryDelaysMs?: readonly number[];
}): void {
  retryDelaysMs = options.retryDelaysMs ?? retryDelaysMs;
  spacingMs = options.spacingMs ?? spacingMs;
  cooldownMs = options.cooldownMs ?? cooldownMs;
}

/** Back to the defaults with an empty gate (tests). Whoever still waits is told nothing was sent. */
export function resetLimiter(): void {
  clearTimeout(timer);
  timer = undefined;
  nextStart = 0;
  cooldownUntil = 0;
  writing = false;
  spacingMs = DEFAULT_SPACING_MS;
  cooldownMs = DEFAULT_LIMITER_COOLDOWN_MS;
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS;
  for (const waiter of [...writers.splice(0), ...gate.splice(0)]) waiter.drop();
}

/** Who hears about 429 answers. One slot: a new listener replaces the old one. */
export function onRateLimited(next: ((event: RateLimitEvent) => void) | undefined): void {
  listener = next;
}

/** Who hears about reads that are repeated. One slot, as above. */
export function onConnectionRetry(next: ((event: ConnectionRetryEvent) => void) | undefined): void {
  retryListener = next;
}

function pump(): void {
  if (pumping) return;
  pumping = true;
  clearTimeout(timer);
  timer = undefined;
  try {
    while (gate.length > 0) {
      const now = Date.now();
      const wait = Math.max(nextStart, cooldownUntil) - now;
      if (wait > 0) {
        timer = setTimeout(pump, wait);
        return;
      }
      const previous = nextStart;
      nextStart = now + spacingMs;
      if (!gate.shift()!.send()) nextStart = previous;
    }
  } finally {
    pumping = false;
  }
}

function releaseWrite(): void {
  const next = writers.shift();
  if (!next) {
    writing = false;
    return;
  }
  gate.push(next);
  pump();
}

function noteRateLimit(url: string, method: string, response: Response): void {
  const header = response.headers.get('retry-after');
  const seconds = header?.trim() ? Number(header) : NaN;
  const waitMs = Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, MAX_RETRY_AFTER_MS) : cooldownMs;
  cooldownUntil = Math.max(cooldownUntil, Date.now() + waitMs);
  try {
    listener?.({ method, path: new URL(url).pathname, waitMs });
  } catch {
    // Telling about the limit must never fail the request.
  }
}

/**
 * `fetch` through the shared gate. A 429 answer is returned to the caller like any other.
 * A read whose connection fails joins the gate again after a wait; a write never
 * does, because the site may have applied it.
 */
export async function wporgFetch(
  url: string,
  init: RequestInit = {},
  options: WporgFetchOptions = {},
): Promise<Response> {
  const read = !options.write && (init.method ?? 'GET') === 'GET';
  const delays = read && options.retry !== false ? retryDelaysMs : [];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const response = await throughGate(url, init, options);
      // The connection can also be lost while the page comes in. The copy is read
      // here, so the caller's own read finds everything already there.
      if (read) await response.clone().arrayBuffer();
      return response;
    } catch (error: unknown) {
      const code = connectionCode(error);
      if (code === undefined || init.signal?.aborted) throw error;
      const delay = delays[attempt];
      if (delay === undefined) {
        throw new TypeError(`translate.wordpress.org bağlantısı kurulamadı ya da koptu (${code})`, { cause: error });
      }
      try {
        retryListener?.({ path: new URL(url).pathname, code, waitMs: delay });
      } catch {
        // Telling about it must never fail the request.
      }
      await pause(delay, init.signal ?? undefined);
    }
  }
}

/** Ends early on an abort; the gate then refuses the request itself. */
function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    const end = (): void => {
      clearTimeout(wait);
      signal?.removeEventListener('abort', end);
      resolve();
    };
    const wait = setTimeout(end, ms);
    signal?.addEventListener('abort', end, { once: true });
  });
}

function throughGate(url: string, init: RequestInit, options: WporgFetchOptions): Promise<Response> {
  const { write = false, onSend, timeoutMs } = options;
  const signal = init.signal ?? undefined;

  return new Promise<Response>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new NotSentError(signal.reason));
      return;
    }

    const done = (): void => {
      if (write) releaseWrite();
    };
    const waiter: Waiter = {
      drop: () => {
        signal?.removeEventListener('abort', onAbort);
        reject(new NotSentError(signal?.reason));
      },
      send: () => {
        signal?.removeEventListener('abort', onAbort);
        let request: Promise<Response>;
        try {
          if (signal?.aborted) throw new NotSentError(signal.reason);
          onSend?.();
        } catch (error) {
          reject(error as Error);
          // After the pump has finished with this slot.
          queueMicrotask(done);
          return false;
        }
        try {
          let sendInit = init;
          if (timeoutMs !== undefined) {
            const timeout = AbortSignal.timeout(timeoutMs);
            sendInit = { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
          }
          request = fetch(url, sendInit);
        } catch (error) {
          request = Promise.reject(error as Error);
        }
        request.then(
          (response) => {
            if (response.status === 429) noteRateLimit(url, init.method ?? 'GET', response);
            done();
            resolve(response);
          },
          (error: unknown) => {
            done();
            reject(error as Error);
          },
        );
        return true;
      },
    };

    const onAbort = (): void => {
      const queued = gate.indexOf(waiter);
      if (queued >= 0) {
        gate.splice(queued, 1);
        // Its turn at writing passes on.
        done();
        if (gate.length === 0) {
          clearTimeout(timer);
          timer = undefined;
        }
      } else {
        const held = writers.indexOf(waiter);
        if (held >= 0) writers.splice(held, 1);
      }
      reject(new NotSentError(signal?.reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    // The write turn is taken before joining the gate, so a slow POST never
    // parks the reads queued behind the next one.
    if (write && writing) {
      writers.push(waiter);
      return;
    }
    if (write) writing = true;
    gate.push(waiter);
    pump();
  });
}

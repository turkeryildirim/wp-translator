import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { startServer } from '../src/server/http.ts';
import {
  configureLimiter,
  NotSentError,
  onRateLimited,
  resetLimiter,
  wporgFetch,
} from '../src/wporg/limiter.ts';

const ORIGIN = 'https://translate.wordpress.org';

interface Sent {
  url: string;
  at: number;
  signal: AbortSignal | null | undefined;
  answer: (status?: number, headers?: Record<string, string>) => void;
}

const sent: Sent[] = [];
const urls = (): string[] => sent.map((s) => s.url.replace(ORIGIN, ''));
const get = (path: string, init?: RequestInit, options?: Parameters<typeof wporgFetch>[2]): Promise<Response> => {
  const request = wporgFetch(`${ORIGIN}${path}`, init, options);
  // Whatever is still waiting when a test ends is dropped by the reset.
  request.catch(() => {});
  return request;
};
const tick = (ms = 0): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

/** Every request hangs until the test answers it. */
const stubHanging = (): void => {
  vi.stubGlobal('fetch', (url: string, init?: RequestInit) =>
    new Promise<Response>((resolve) => {
      sent.push({
        url,
        at: Date.now(),
        signal: init?.signal,
        answer: (status = 200, headers = {}) => resolve(new Response('x', { status, headers })),
      });
    }),
  );
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  resetLimiter();
  sent.length = 0;
  stubHanging();
});

afterEach(() => {
  onRateLimited(undefined);
  resetLimiter();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('the gate', () => {
  it('starts requests in order, half a second apart, without waiting for answers', async () => {
    void get('/a');
    void get('/b');
    void get('/c');
    expect(urls()).toEqual(['/a']);
    await tick(499);
    expect(urls()).toEqual(['/a']);
    await tick(501);
    expect(urls()).toEqual(['/a', '/b', '/c']);
    expect(sent.map((s) => s.at)).toEqual([0, 500, 1000]);
  });

  it('sends one write at a time and lets reads pass the writes that wait', async () => {
    configureLimiter({ spacingMs: 10 });
    const first = get('/w1', { method: 'POST' }, { write: true });
    void get('/w2', { method: 'POST' }, { write: true });
    void get('/read');
    await tick(1000);
    expect(urls()).toEqual(['/w1', '/read']);
    sent[0]!.answer();
    await first;
    await tick(10);
    expect(urls()).toEqual(['/w1', '/read', '/w2']);
  });

  it('passes the write turn on when a waiting write is aborted', async () => {
    configureLimiter({ spacingMs: 0 });
    void get('/w1', { method: 'POST' }, { write: true });
    const controller = new AbortController();
    const second = get('/w2', { method: 'POST', signal: controller.signal }, { write: true });
    void get('/w3', { method: 'POST' }, { write: true });
    const refused = expect(second).rejects.toBeInstanceOf(NotSentError);
    controller.abort();
    await refused;
    sent[0]!.answer();
    await tick();
    expect(urls()).toEqual(['/w1', '/w3']);
  });

  it('lets an aborted waiter leave without sending it, delaying the others or leaving a timer', async () => {
    const onSend = vi.fn();
    const controller = new AbortController();
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    void get('/a');
    const aborted = get('/b', { signal: controller.signal }, { onSend });
    void get('/c');
    const refused = expect(aborted).rejects.toBeInstanceOf(NotSentError);
    controller.abort();
    await refused;
    await tick(500);
    expect(urls()).toEqual(['/a', '/c']);
    expect(sent[1]!.at).toBe(500);
    expect(onSend).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
    expect(removed).not.toHaveBeenCalled();
  });

  it('stops its timer when the last waiter leaves, and drops its listener when sending', async () => {
    const sentSignal = new AbortController();
    const removed = vi.spyOn(sentSignal.signal, 'removeEventListener');
    void get('/a', { signal: sentSignal.signal });
    expect(removed).toHaveBeenCalledWith('abort', expect.any(Function));
    const controller = new AbortController();
    const queued = get('/b', { signal: controller.signal });
    expect(vi.getTimerCount()).toBe(1);
    const gone = expect(queued).rejects.toBeInstanceOf(NotSentError);
    controller.abort();
    await gone;
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps a request from going out when onSend throws, and goes on', async () => {
    configureLimiter({ spacingMs: 0 });
    const refused = get('/a', {}, { write: true, onSend: () => { throw new Error('no'); } });
    await expect(refused).rejects.toThrow('no');
    void get('/b', {}, { write: true });
    await tick();
    expect(urls()).toEqual(['/b']);
  });

  it('times the request from the moment it is sent, not from when it was asked for', async () => {
    vi.useRealTimers();
    configureLimiter({ spacingMs: 200 });
    void get('/a');
    void get('/b', {}, { timeoutMs: 150 });
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(urls()).toEqual(['/a', '/b']);
    // Older than the timeout, yet not timed out: the wait in the gate did not count.
    expect(sent[1]!.signal!.aborted).toBe(false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sent[1]!.signal!.aborted).toBe(true);
  });
});

describe('the shared cooldown', () => {
  beforeEach(() => configureLimiter({ spacingMs: 0 }));

  it('makes every caller wait after anybody\'s 429, which is returned and not retried', async () => {
    const limited = get('/queue');
    sent[0]!.answer(429);
    expect((await limited).status).toBe(429);
    void get('/completion');
    void get('/sync', { method: 'POST' }, { write: true });
    await tick(59_999);
    expect(urls()).toEqual(['/queue']);
    await tick(1);
    expect(urls()).toEqual(['/queue', '/completion', '/sync']);
  });

  it('honours Retry-After up to two minutes and never shortens a running cooldown', async () => {
    const a = get('/a');
    const b = get('/b');
    sent[0]!.answer(429, { 'retry-after': '3600' });
    sent[1]!.answer(429, { 'retry-after': '1' });
    await Promise.all([a, b]);
    void get('/c');
    await tick(119_999);
    expect(urls()).toEqual(['/a', '/b']);
    await tick(1);
    expect(urls()).toContain('/c');
  });

  it('does not add to a caller\'s own backoff', async () => {
    const a = get('/a');
    sent[0]!.answer(429, { 'retry-after': '10' });
    await a;
    await tick(8_000);
    void get('/retry');
    await tick(2_000);
    expect(sent[1]!.at).toBe(10_000);
  });
});

describe('the 429 record', () => {
  it('writes one warning with method, path and wait, and no cookie, nonce or query', async () => {
    const db = openDb(':memory:');
    vi.useRealTimers();
    const server = startServer({ db, port: 0 });
    try {
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('slow', { status: 429, headers: { 'retry-after': '0' } })));
      await wporgFetch(`${ORIGIN}/projects/x/-set-status/?_gp_route_nonce=SECRETNONCE`, {
        method: 'POST',
        headers: { Cookie: 'SECRETCOOKIE' },
        body: '_gp_route_nonce=SECRETNONCE',
      });
      const { entries, total } = listSystemLogs(db, { category: 'glotpress' });
      expect(total).toBe(1);
      expect(entries[0]!.level).toBe('warn');
      expect(entries[0]!.message).toContain('POST /projects/x/-set-status/');
      expect(JSON.stringify(entries[0])).not.toMatch(/SECRET|nonce/i);
    } finally {
      server.close();
      db.close();
    }
  });
});

describe('the only door', () => {
  it('no other module under src calls fetch for translate.wordpress.org', () => {
    const root = join(import.meta.dirname, '../src');
    const direct = readdirSync(root, { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts'))
      .filter((file) => /\bfetch\(|globalThis\.fetch/.test(readFileSync(join(root, file), 'utf8')))
      .map((file) => relative('.', file))
      .sort();
    // metadata.ts asks api.wordpress.org and polyglots.ts make.wordpress.org.
    expect(direct).toEqual(['wporg/limiter.ts', 'wporg/metadata.ts', 'wporg/polyglots.ts']);
  });
});

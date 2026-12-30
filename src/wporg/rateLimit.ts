/** What a long run does about a 429, shared by the queue and the completer. */
import { sleep } from './completionScan.ts';

/** How long a rate-limited step waits before its one retry. translate.wordpress.org asked for about 60 s. */
export const DEFAULT_COOLDOWN_MS = 90_000;
/** Consecutive rate-limited failures that end the run. */
const MAX_RATE_LIMIT_FAILURES = 2;

/** Raised when the site keeps answering 429: the run stops with one error (after the usual cleanup). */
export class RateLimitHalt extends Error {
  constructor() {
    super(
      'translate.wordpress.org istek sınırı uyguladı (art arda 2 kez HTTP 429, beklemeye rağmen). Çalışma durduruldu; birkaç dakika bekleyip yeniden deneyin.',
    );
    this.name = 'RateLimitHalt';
  }
}

/** A failure that is the site's rate limit and left nothing half-done (so the step can be repeated). */
const isRateLimited = (err: unknown): boolean =>
  err instanceof Error && (err.name === 'RateLimited' || err.name === 'RateLimitedBeforePost');

/** Runs one step; a rate-limited failure waits out a cooldown and repeats the step once, a second in a row halts the run. */
export type RateLimitGuard = <T>(what: string, step: () => Promise<T>) => Promise<T>;

export function createRateLimitGuard(options: {
  signal?: AbortSignal | undefined;
  cooldownMs?: number | undefined;
  /** Told before each wait, in Turkish, for the live log. */
  onWait: (text: string) => void;
}): RateLimitGuard {
  const { signal, onWait } = options;
  const cooldown = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
  /** Rate-limited failures in a row, reset by any step that gets through. */
  let streak = 0;
  return async <T>(what: string, step: () => Promise<T>): Promise<T> => {
    for (;;) {
      try {
        const value = await step();
        streak = 0;
        return value;
      } catch (err: unknown) {
        if (!isRateLimited(err) || signal?.aborted) throw err;
        streak += 1;
        if (streak >= MAX_RATE_LIMIT_FAILURES) throw new RateLimitHalt();
        onWait(`${what}: translate.wordpress.org istek sınırı (429). ${Math.round(cooldown / 1000)} sn beklenip bir kez daha denenecek.`);
        await sleep(cooldown, signal);
      }
    }
  };
}

/**
 * The model requests of one completer run, shared by every sub-project it has open.
 *
 * `lanes` slots, one per request (and so per CLI process). A free slot goes to
 * the waiting request with the lowest priority number — the earliest sub-project
 * — so early sub-projects finish first and later ones only fill spare capacity.
 *
 * Why nothing here can deadlock (`throughPool` is the only user of the claims):
 * - a question is claimed only by a slot holder, between acquire and release;
 * - a claim holder awaits nothing but its own provider request, and its claim
 *   resolves (never rejects) once that request's answer is in the AI memory;
 * - whoever waits for somebody else's claim holds no slot and no claim.
 * So every wait ends in a provider request that holds a slot and waits for nobody.
 */

/** Refused because a request elsewhere in the run failed. Not the refused caller's own failure. */
export class PoolClosed extends Error {
  constructor() {
    super('Model hatası nedeniyle yeni istek gönderilmiyor.');
    this.name = 'PoolClosed';
  }
}

export interface Pool {
  readonly lanes: number;
  /** Slots in use right now. */
  busy(): number;
  /** The first failure that closed the pool. */
  failure(): string | undefined;
  /** Close the pool: waiting and later acquires are refused, requests out may finish. */
  fail(reason: string): void;
  /** Throws once the pool is closed; called before every request, retries included. */
  assertOpen(): void;
  /** Wait for a slot; the result releases it (calling it again does nothing). */
  acquire(priority: number, signal?: AbortSignal): Promise<() => void>;
  /** Marks these questions as being asked; the result ends the claim. */
  claim(keys: readonly string[]): () => void;
  /** Settles when the request asking this question is over, or undefined when nobody asks it. */
  claimed(key: string): Promise<void> | undefined;
}

interface Waiter {
  priority: number;
  grant: () => void;
  refuse: (error: Error) => void;
}

const aborted = (): Error => Object.assign(new Error('aborted'), { name: 'AbortError' });

export function createPool(options: { lanes: number; staggerMs?: number | undefined }): Pool {
  const lanes = Math.max(1, options.lanes);
  const stagger = options.staggerMs ?? 0;
  const waiting: Waiter[] = [];
  const claims = new Map<string, Promise<void>>();
  let busy = 0;
  /** Slots that have been used at least once; only a new one waits for the stagger. */
  let opened = 0;
  let lastOpened = -Infinity;
  let failure: string | undefined;
  let scheduled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const dispatch = (): void => {
    scheduled = false;
    clearTimeout(timer);
    timer = undefined;
    while (waiting.length > 0 && busy < lanes) {
      if (busy >= opened) {
        const wait = lastOpened + stagger - Date.now();
        if (wait > 0) {
          timer = setTimeout(dispatch, wait);
          return;
        }
        opened += 1;
        lastOpened = Date.now();
      }
      let first = 0;
      for (let at = 1; at < waiting.length; at += 1) {
        if (waiting[at]!.priority < waiting[first]!.priority) first = at;
      }
      busy += 1;
      waiting.splice(first, 1)[0]!.grant();
    }
  };

  // In a later turn, so whoever just released can ask again and be ranked with the rest.
  const schedule = (): void => {
    if (scheduled) return;
    scheduled = true;
    setImmediate(dispatch);
  };

  return {
    lanes,
    busy: () => busy,
    failure: () => failure,
    fail(reason) {
      if (failure !== undefined) return;
      failure = reason;
      clearTimeout(timer);
      timer = undefined;
      for (const waiter of waiting.splice(0)) waiter.refuse(new PoolClosed());
    },
    assertOpen() {
      if (failure !== undefined) throw new PoolClosed();
    },
    acquire(priority, signal) {
      return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(aborted());
        if (failure !== undefined) return reject(new PoolClosed());
        const onAbort = (): void => {
          waiting.splice(waiting.indexOf(waiter), 1);
          if (waiting.length === 0) {
            clearTimeout(timer);
            timer = undefined;
          }
          reject(aborted());
        };
        const waiter: Waiter = {
          priority,
          grant: () => {
            signal?.removeEventListener('abort', onAbort);
            let held = true;
            resolve(() => {
              if (!held) return;
              held = false;
              busy -= 1;
              schedule();
            });
          },
          refuse: (error) => {
            signal?.removeEventListener('abort', onAbort);
            reject(error);
          },
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        waiting.push(waiter);
        schedule();
      });
    },
    claim(keys) {
      let done: () => void = () => undefined;
      const over = new Promise<void>((resolve) => {
        done = resolve;
      });
      for (const key of keys) claims.set(key, over);
      return () => {
        for (const key of keys) if (claims.get(key) === over) claims.delete(key);
        done();
      };
    },
    claimed: (key) => claims.get(key),
  };
}

/** `work`, or an AbortError as soon as the signal fires. */
function orAbort(work: Promise<unknown>, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted());
    const onAbort = (): void => reject(aborted());
    signal?.addEventListener('abort', onAbort, { once: true });
    void work.then(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    });
  });
}

/**
 * One batch through the pool: take a slot, look the batch up in the AI memory,
 * and ask the model for the rest. A question another batch is asking right now
 * is not asked twice: the slot is given back, that answer is waited for, and the
 * question goes round again (memory first). Without a pool: look up, then ask.
 *
 * `lookup` returns the items still to be asked (same ids); `send` asks them and
 * stores the answers in the AI memory before it returns.
 */
export async function throughPool<T extends { i: number }>(
  options: { pool: Pool | undefined; priority: number; signal: AbortSignal | undefined; keyOf: (item: T) => string },
  items: readonly T[],
  work: { lookup: (items: readonly T[]) => readonly T[]; send: (ask: readonly T[]) => Promise<void> },
): Promise<void> {
  const { pool, priority, signal, keyOf } = options;
  if (!pool) {
    const ask = work.lookup(items);
    if (ask.length > 0) await work.send(ask);
    return;
  }

  let left = items;
  while (left.length > 0) {
    const others = new Set<Promise<void>>();
    const later = new Set<number>();
    const release = await pool.acquire(priority, signal);
    try {
      const mine: T[] = [];
      for (const item of work.lookup(left)) {
        const other = pool.claimed(keyOf(item));
        if (other) {
          later.add(item.i);
          others.add(other);
        } else mine.push(item);
      }
      if (mine.length > 0) {
        const done = pool.claim(mine.map(keyOf));
        try {
          await work.send(mine);
        } finally {
          done();
        }
      }
    } finally {
      release();
    }
    left = left.filter((item) => later.has(item.i));
    if (others.size > 0) await orAbort(Promise.all(others), signal);
  }
}

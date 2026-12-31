import { describe, expect, it } from 'vitest';
import { createPool, PoolClosed, throughPool, type Pool } from '../src/translate/pool.ts';

/** Lets every pending dispatch and continuation run. */
const settle = async (): Promise<void> => {
  for (let n = 0; n < 5; n += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A batch through the pool whose requests end when the test says so. */
const batch = (pool: Pool, priority: number, keys: string[], memory: Set<string>, signal?: AbortSignal) => {
  const asked: string[][] = [];
  const pending: { resolve: () => void; reject: (error: Error) => void }[] = [];
  const done = throughPool(
    { pool, priority, signal, keyOf: (item: { i: number; key: string }) => item.key },
    keys.map((key, i) => ({ i, key })),
    {
      lookup: (items) => items.filter((item) => !memory.has(item.key)),
      send: async (ask) => {
        pool.assertOpen();
        asked.push(ask.map((item) => item.key));
        await new Promise<void>((resolve, reject) => pending.push({ resolve, reject })).catch((error: Error) => {
          pool.fail(error.message);
          throw error;
        });
        for (const item of ask) memory.add(item.key);
      },
    },
  );
  done.catch(() => undefined);
  return { done, asked, answer: () => pending.shift()!.resolve(), fail: () => pending.shift()!.reject(new Error('boom')) };
};

describe('the shared request pool', () => {
  it('gives a freed slot to the lowest priority waiting, including whoever just released it', async () => {
    const pool = createPool({ lanes: 1 });
    const order: string[] = [];
    const worker = async (name: string, priority: number): Promise<void> => {
      for (let n = 0; n < 2; n += 1) {
        const release = await pool.acquire(priority);
        order.push(name);
        release();
        release(); // twice is once
      }
    };
    await Promise.all([worker('late', 2), worker('early', 1)]);

    expect(order).toEqual(['early', 'early', 'late', 'late']);
    expect(pool.busy()).toBe(0);
  });

  it('pays the stagger once: a slot used before is handed on at once', async () => {
    const pool = createPool({ lanes: 2, staggerMs: 60_000 });
    (await pool.acquire(0))();
    const release = await pool.acquire(0);
    const abort = new AbortController();
    const second = pool.acquire(0, abort.signal); // the second slot is new, so it waits
    await settle();
    expect(pool.busy()).toBe(1);
    release();
    (await second)();
    abort.abort();
  });

  it.each([1, 2, 3])('asks a shared question once and never deadlocks with %i lane(s)', async (lanes) => {
    const pool = createPool({ lanes });
    const memory = new Set<string>();
    const batches = [batch(pool, 1, ['x', 'a'], memory), batch(pool, 2, ['x', 'y'], memory), batch(pool, 3, ['y', 'x'], memory)];
    let over = false;
    const all = Promise.all(batches.map((b) => b.done)).then(() => (over = true));
    const answered = batches.map(() => 0);
    for (let round = 0; round < 20 && !over; round += 1) {
      await settle();
      batches.forEach((b, at) => {
        while (answered[at]! < b.asked.length) {
          b.answer();
          answered[at]! += 1;
        }
      });
    }
    await all;

    expect(batches.flatMap((b) => b.asked.flat()).sort()).toEqual(['a', 'x', 'y']);
    expect(pool.busy()).toBe(0);
  });

  it('holds no slot while waiting for another request', async () => {
    const pool = createPool({ lanes: 2 });
    const memory = new Set<string>();
    const first = batch(pool, 1, ['x'], memory);
    const second = batch(pool, 2, ['x'], memory);
    await settle();

    expect(second.asked).toEqual([]);
    expect(pool.busy()).toBe(1);
    first.answer();
    await Promise.all([first.done, second.done]);
    expect(second.asked).toEqual([]);
  });

  it('closes on a failure: whoever waits, for a slot or for that answer, asks nothing', async () => {
    const pool = createPool({ lanes: 2 });
    const memory = new Set<string>();
    const failing = batch(pool, 1, ['x'], memory);
    const waitsForAnswer = batch(pool, 2, ['x'], memory);
    const other = batch(pool, 3, ['y'], memory);
    const waitsForSlot = batch(pool, 4, ['z'], memory);
    await settle();
    failing.fail();

    await expect(failing.done).rejects.toThrow('boom');
    await expect(waitsForAnswer.done).rejects.toThrow(PoolClosed);
    await expect(waitsForSlot.done).rejects.toThrow(PoolClosed);
    other.answer(); // already out: it finishes
    await other.done;
    expect([waitsForAnswer.asked, waitsForSlot.asked]).toEqual([[], []]);
    expect(pool.failure()).toBe('boom');
    expect(pool.busy()).toBe(0);
  });

  it('gives up on abort, for a slot and for another request alike', async () => {
    const pool = createPool({ lanes: 2 });
    const memory = new Set<string>();
    const abort = new AbortController();
    const first = batch(pool, 1, ['x'], memory);
    const waitsForAnswer = batch(pool, 2, ['x'], memory, abort.signal);
    await settle();
    abort.abort();

    await expect(waitsForAnswer.done).rejects.toMatchObject({ name: 'AbortError' });
    await expect(pool.acquire(3, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    first.answer();
    await first.done;
    expect(pool.busy()).toBe(0);
  });
});

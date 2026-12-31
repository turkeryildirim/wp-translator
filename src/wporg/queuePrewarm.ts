/**
 * The queue's look-ahead: reads the next targets' pages and puts the questions
 * the walk will have to the model into the shared pool, so the answers are there
 * when the walk arrives.
 *
 * It only fills caches (AI memory and the run's answer record). It writes nothing
 * to translate.wordpress.org, records no audit, counts no row and changes no
 * progress status; the walk judges what is live when it acts, and is correct
 * with or without it.
 */
import type { Db } from '../db/open.ts';
import { ModelError } from '../server/errors.ts';
import { proposeTranslations, type TargetAnswers } from '../server/propose.ts';
import { proposalItems, unsettledLocally } from '../server/resolvePending.ts';
import { PoolClosed, type Pool } from '../translate/pool.ts';
import type { TranslationProvider } from '../translate/types.ts';
import type { Submission } from '../judge/verdict.ts';
import type { Engine } from '../server/translate.ts';
import { RateLimitHalt, type RateLimitGuard } from './rateLimit.ts';
import { fetchQueuePage, type QueueRow } from './reviewer.ts';
import type { QueueTarget } from './scanner.ts';
import { errorText } from './queueActions.ts';

/** Targets being prepared at a time, the one the walk is on included. */
export const PREWARM_TARGETS = 4;
/** Rows judged locally between two turns of the event loop. */
const JUDGE_SLICE = 200;

export const submissionOf = (row: QueueRow): Submission => ({
  id: row.translationId,
  source: row.source,
  ...(row.sourcePlural ? { sourcePlural: row.sourcePlural } : {}),
  ...(row.context ? { context: row.context } : {}),
  translation: row.translation,
  ...(row.translationPlural ? { translationPlural: row.translationPlural } : {}),
});

export interface Prewarm {
  /** Keeps the targets from `current` on in preparation; resolves once `current`'s pages are read. */
  ready(current: number): Promise<void>;
  /** The walk of this target is over: stop preparing it and forget it. */
  done(index: number): void;
  /** What has been asked for a target; the walk of it shares this. */
  record(index: number): TargetAnswers;
  /** How many targets after `current` are fully prepared. */
  ahead(current: number): number;
  /** Resolves once everything started so far has unwound. */
  settled(): Promise<void>;
  /** Aborts and waits. */
  close(): Promise<void>;
}

export function createPrewarm(options: {
  db: Db;
  targets: readonly QueueTarget[];
  cookie: string;
  /** Aborted on stop and halt. */
  signal: AbortSignal;
  guard: RateLimitGuard;
  pool: Pool;
  /** Rows the run has already decided. */
  decided: ReadonlySet<number>;
  /** In apply mode a page without any nonce halts the walk, so nothing is asked for it. */
  apply: boolean;
  engine: Engine;
  model: string | undefined;
  provider: TranslationProvider | undefined;
  pauseMs: number;
  maxFetches: number;
  onWarn: (text: string, details?: unknown) => void;
  /** The site keeps answering 429: the run ends. */
  onHalt: (message: string) => void;
}): Prewarm {
  const { db, targets, pool, engine, model } = options;
  const controller = new AbortController();
  const signal = AbortSignal.any([options.signal, controller.signal]);
  const reads = new Map<number, Promise<void>>();
  const prepared = new Set<number>();
  /** One per target still wanted: its walk's end aborts what is left of its preparation. */
  const wanted = new Map<number, AbortController>();
  const work = new Set<Promise<void>>();
  const records = new Map<number, TargetAnswers>();
  const record = (index: number): TargetAnswers => {
    let held = records.get(index);
    if (!held) records.set(index, (held = new Map()));
    return held;
  };
  let chain = Promise.resolve();
  let next = 0;
  let warned = false;

  /** Every row of a target's queue, read only. Undefined when there is nothing to prepare. */
  const read = async (target: QueueTarget, signal: AbortSignal): Promise<Submission[] | undefined> => {
    const rows = new Map<number, Submission>();
    const visited = new Set<string>();
    let url: string | undefined = target.queueUrl;
    while (url && !visited.has(url) && visited.size < options.maxFetches) {
      if (pool.failure() !== undefined) return undefined;
      if (visited.size > 0 && options.pauseMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, options.pauseMs));
      }
      signal.throwIfAborted();
      visited.add(url);
      const pageUrl: string = url;
      const page = await options.guard(`${target.slug}: ön okuma`, () => fetchQueuePage(pageUrl, options.cookie, signal));
      const fresh = page.rows.filter((r) => !options.decided.has(r.translationId));
      if (options.apply) {
        const actionable = fresh.filter((r) => r.status !== 'current' && r.status !== 'rejected');
        if (actionable.length > 0 && actionable.every((r) => !r.approveNonce && !r.rejectNonce)) return undefined;
      }
      for (const row of fresh) rows.set(row.translationId, submissionOf(row));
      url = page.rows.length > 0 ? page.nextPageUrl : undefined;
    }
    return [...rows.values()];
  };

  const prepare = async (
    index: number,
    target: QueueTarget,
    rows: Submission[],
    signal: AbortSignal,
  ): Promise<void> => {
    try {
      const open: Submission[] = [];
      for (let at = 0; at < rows.length; at += JUDGE_SLICE) {
        // A turn between slices only: the first questions are on their way before the walk asks.
        if (at > 0) await new Promise((resolve) => setImmediate(resolve));
        signal.throwIfAborted();
        open.push(...unsettledLocally(db, target.projectPath, rows.slice(at, at + JUDGE_SLICE)));
      }
      if (open.length > 0) {
        await proposeTranslations(
          db,
          { projectPath: target.projectPath, skipGlossary: true, items: proposalItems(open) },
          {
            engine,
            ...(model ? { model } : {}),
            ...(engine === 'opencode' ? { agent: 'wp-translator' } : {}),
            ...(options.provider ? { provider: options.provider } : {}),
            signal,
            pool,
            priority: index,
            answers: record(index),
            quiet: true,
          },
        );
      }
      if (!signal.aborted) prepared.add(index);
    } catch (err: unknown) {
      if (signal.aborted || err instanceof PoolClosed) return;
      if (err instanceof ModelError) {
        pool.fail(err.reason);
        if (warned) return;
        warned = true;
        options.onWarn(
          `Model ulaşılamıyor (${engine}/${model ?? 'varsayılan model'}): ${err.reason}. Yeni model isteği gönderilmiyor; model gerektiren ilk satırda çalışma duracak.`,
          { engine, model, reason: err.reason, project: target.slug },
        );
        return;
      }
      options.onWarn(`${target.slug}: öneriler önceden hazırlanamadı: ${errorText(err)}`, { target });
    }
  };

  const readAhead = async (index: number): Promise<void> => {
    const target = targets[index]!;
    const own = wanted.get(index);
    if (!own) return;
    const targetSignal = AbortSignal.any([signal, own.signal]);
    try {
      // With the model gone there is nothing to prepare for.
      if (targetSignal.aborted || pool.failure() !== undefined) return;
      const rows = await read(target, targetSignal);
      if (!rows) return;
      const running: Promise<void> = prepare(index, target, rows, targetSignal)
        .catch(() => undefined)
        .finally(() => work.delete(running));
      work.add(running);
    } catch (err: unknown) {
      if (targetSignal.aborted) return;
      if (err instanceof RateLimitHalt) options.onHalt(err.message);
      else options.onWarn(`${target.slug}: kuyruk sayfaları önceden okunamadı: ${errorText(err)}`, { target });
    }
  };

  const settled = async (): Promise<void> => {
    await chain;
    await Promise.all(work);
  };

  return {
    record,
    ready(current) {
      for (; next < Math.min(current + PREWARM_TARGETS, targets.length); next++) {
        const index = next;
        wanted.set(index, new AbortController());
        // One target's pages at a time, in run order.
        chain = chain.then(() => readAhead(index)).catch(() => undefined);
        reads.set(index, chain);
      }
      return reads.get(current) ?? Promise.resolve();
    },
    done(index) {
      wanted.get(index)?.abort();
      wanted.delete(index);
      reads.delete(index);
      prepared.delete(index);
      records.delete(index);
    },
    ahead: (current) => [...prepared].filter((index) => index > current).length,
    settled,
    async close() {
      controller.abort();
      await settled();
    },
  };
}

import type { Db } from '../db/open.ts';
import { collectTerms, type Term } from '../glossary/terminology.ts';
import { applyGlossary } from '../glossary/match.ts';
import { checkTranslation } from '../quality/check.ts';
import { repairTranslationUnit } from '../quality/repair.ts';
import { keyOf, recallItem, rememberItems, reshape, splitByMemory } from '../ai/translationMemory.ts';
import { AgyProvider } from '../translate/agy.ts';
import { ClaudeProvider } from '../translate/claude.ts';
import { CodexProvider } from '../translate/codex.ts';
import { DEFAULT_TIMEOUT_MS, OpencodeProvider } from '../translate/opencode.ts';
import { askBatch, correctRefused } from '../translate/batch.ts';
import { developerNote } from '../translate/prompt.ts';
import type { RequestItem, ResponseItem, TranslationProvider } from '../translate/types.ts';
import { binaryFor, lanesFor } from '../db/aiSettings.ts';
import { logMessage } from '../db/logs.ts';
import { styleGuideFor } from './tags.ts';
import { PoolClosed, throughPool, type Pool } from '../translate/pool.ts';

/** How many times a batch is sent before it is given up on. */
export const ATTEMPTS = 2;

/** Gap between lanes starting, so the requests do not all arrive together. */
export const STAGGER_MS = 1_000;

/**
 * What one request may hold: this many strings, or this many characters of
 * source, whichever comes first.
 *
 * The response is the binding constraint, and a count alone does not bound it —
 * a couple of dozen interface labels are a few hundred characters, ten readme
 * paragraphs are six thousand, and the second takes long enough to pass any
 * timeout the first would never approach. The character cap is what holds long
 * strings to a small request; the count only decides for short ones.
 */
export const DEFAULT_CHUNK = 25;
export const DEFAULT_CHUNK_CHARS = 2_000;

/** Strings looked up in the AI memory between two turns of the event loop. */
export const MEMORY_SLICE = 200;

export interface TranslateProgress {
  running: boolean;
  projectId: number | null;
  done: number;
  total: number;
  /** Returned by the model and stored, pending review. */
  translated: number;
  /** Returned but refused by the quality checks; stored anyway, still in review. */
  flagged: number;
  /**
   * Answers thrown away because the owner changed the unit while the model was
   * working. The owner's version stands; the unit is not retried by this run.
   */
  skippedChanged: number;
  errors: { chunk: number; message: string }[];
  /** The tail of what the provider wrote, newest last, for watching a run. */
  log: string[];
  /**
   * When the oldest request still out went, as epoch milliseconds, or null when
   * nothing is out. opencode delivers an answer in one piece rather than
   * streaming it, so elapsed time is the only sign of life there is.
   */
  waitingSince: number | null;
  /** How many requests are out right now. */
  inFlight: number;
  /** Answers served from what the model has already said, rather than bought. */
  reused: number;
  /**
   * Units the Sözlük / Terim Bankası filled before anything was sent to the
   * model: the run's first step, so only what remains is looked up in the AI
   * memory and then asked of the model.
   */
  filledByGlossary: number;
  /** How long one request may take before it is killed. */
  timeoutMs: number;
  /**
   * Which CLI and model this run is actually using.
   *
   * Reported because a run's log is not obviously one CLI's rather than the
   * other's, and "it translated with the engine I did not pick" is otherwise
   * impossible to tell from "that engine's output looks like this".
   */
  engine: Engine;
  model: string | null;
  finishedAt: string | null;
  currentChunk?: { current: number; total: number; sample?: string | undefined } | null;
}

/** Enough to see what a request is doing without the payload becoming the page. */
const LOG_LINES = 200;
const LOG_WIDTH = 300;

const idle = (): TranslateProgress => ({
  running: false,
  projectId: null,
  done: 0,
  total: 0,
  translated: 0,
  flagged: 0,
  skippedChanged: 0,
  errors: [],
  log: [],
  waitingSince: null,
  inFlight: 0,
  reused: 0,
  filledByGlossary: 0,
  timeoutMs: 0,
  engine: 'opencode',
  model: null,
  finishedAt: null,
  currentChunk: null,
});

/** One translation run: its own progress, its own stop. */
export interface TranslationRun {
  progress: TranslateProgress;
  stop(): void;
  /** Settles when the run's loop has fully returned. */
  settled: Promise<void>;
}

/** The review screen's run: one for the process. */
let current: TranslationRun | null = null;
let progress: TranslateProgress = idle();
/** Settles when the latest run's loop has fully returned. */
let runSettled: Promise<void> = Promise.resolve();
/** Projects a run outside the singleton (the completer) is translating. */
const held = new Set<number>();

/** Resolves once the latest translation run has fully unwound (for app quit and tests). */
export const whenTranslationSettled = (): Promise<void> => runSettled;

export const translateProgress = (): TranslateProgress => progress;

/**
 * Whether the review screen's run is active; with a project id, whether ANY run
 * (the completer's included) is translating that project.
 *
 * Rowids are reused after a project is reloaded, so anything that replaces or
 * deletes a project's units has to know a run is still holding their ids.
 */
export const isTranslating = (projectId?: number): boolean =>
  projectId === undefined
    ? progress.running
    : (progress.running && progress.projectId === projectId) || held.has(projectId);

/**
 * Stop the run after the request in flight.
 *
 * Aborting kills the provider's process, so the chunk it was on is lost and
 * stays untranslated — which is what a failed chunk already does, and is why a
 * later run picks up exactly what is left.
 *
 * With a `projectId`, only a run that belongs to that project is stopped: the run
 * state is one global, and a stop aimed at one project must not end another's.
 */
export function stopTranslation(projectId?: number): TranslateProgress {
  if (projectId === undefined || progress.projectId === projectId) current?.stop();
  return progress;
}

/**
 * Which units to send. `waiting` re-translates what nobody has approved, which
 * is how to try again after changing the style guide; `all` overwrites
 * everything, including what came from the service.
 */
export type TranslateScope = 'untranslated' | 'waiting' | 'selected' | 'all';

/** Which CLI does the translating. */
export type Engine = 'opencode' | 'agy' | 'claude' | 'codex';

export interface TranslateOptions {
  chunkSize?: number;
  /** Characters of source per request, alongside `chunkSize`. */
  chunkChars?: number;
  timeoutMs?: number;
  /** Requests out at once; defaults to the engine's setting. One makes the run sequential. */
  lanes?: number;
  /** Gap between lanes starting. */
  staggerMs?: number;
  /** Which CLI to translate through. */
  engine?: Engine;
  model?: string;
  agent?: string;
  /** Executable to spawn; defaults to the engine's own name. */
  binary?: string;
  provider?: TranslationProvider;
  scope?: TranslateScope;
  /** Required by `selected`, ignored otherwise. */
  ids?: readonly number[];
  /** Passed to `applyGlossary`; `skip` leaves several Sözlük readings to the model. */
  ambiguous?: 'first' | 'skip';
  /** Claim no further batch once one has failed all its attempts. */
  stopOnError?: boolean;
  /** Requests take their slot here, shared with other runs; `lanes` and `staggerMs` are then the pool's. */
  pool?: Pool;
  /** Place in the pool's queue; lower is served first. */
  priority?: number;
}

/**
 * Translate a project's units, by default everything the glossary could not
 * fill. Runs in the background and the panel polls it. A chunk is the retry
 * unit: one that fails leaves its units untranslated, so a re-run resumes.
 */
/**
 * The CLI a run will use.
 *
 * Separate and exported so which engine a request selects is a thing a test can
 * assert: constructing a provider starts no process, and the alternative is
 * finding out by watching a run's log.
 */
/**
 * Split units into requests, bounded by count and by source length.
 *
 * A unit longer than the character budget is sent on its own rather than
 * dropped: it is one string and it has to go somewhere.
 */
export function chunk<T extends { msgid: string; msgidPlural?: string | null }>(
  units: readonly T[],
  size: number,
  chars: number,
): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let length = 0;

  for (const unit of units) {
    const cost = unit.msgid.length + (unit.msgidPlural?.length ?? 0);
    if (batch.length > 0 && (batch.length >= size || length + cost > chars)) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(unit);
    length += cost;
  }

  if (batch.length > 0) batches.push(batch);
  return batches;
}

export function providerFor(
  options: TranslateOptions,
  onLine: (line: string) => void,
): TranslationProvider {
  const binary = options.binary ? { binary: options.binary } : {};

  if (options.engine === 'agy') {
    return new AgyProvider({
      ...binary,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      onLine,
    });
  }

  if (options.engine === 'claude') {
    return new ClaudeProvider({
      ...binary,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      onLine,
    });
  }

  if (options.engine === 'codex') {
    return new CodexProvider({
      ...binary,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      onLine,
    });
  }

  return new OpencodeProvider({
    ...binary,
    ...(options.model ? { model: options.model } : {}),
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    onLine,
  });
}

export function startTranslation(
  db: Db,
  projectId: number,
  options: TranslateOptions = {},
): TranslateProgress {
  if (progress.running) return progress;

  current = translationRun(db, projectId, options);
  progress = current.progress;
  runSettled = current.settled;
  return progress;
}

/**
 * A run of the completer's: its own instance, any number at once. The project
 * counts as being translated (`isTranslating(projectId)`) until it has settled.
 */
export function startHeldTranslation(db: Db, projectId: number, options: TranslateOptions = {}): TranslationRun {
  const run = translationRun(db, projectId, options);
  held.add(projectId);
  return { ...run, settled: run.settled.finally(() => held.delete(projectId)) };
}

/** Translate a project's units as an instance of its own; holds no module state. */
export function translationRun(db: Db, projectId: number, options: TranslateOptions = {}): TranslationRun {
  const scope = options.scope ?? 'untranslated';
  const ids = options.ids ?? [];
  // First step of the order Sözlük → Terim Bankası → AI memory → model: whatever
  // the stores can fill is filled, and only the rest is selected for the model.
  const { filled: filledByGlossary, filledIds } = fillFromGlossary(db, projectId, scope, ids, options.ambiguous);
  const pending = (
    scope === 'selected' && ids.length === 0
      ? []
      : (db
          .prepare(
            `SELECT id, msgid, msgid_plural AS msgidPlural, msgctxt, extracted_comments AS extractedComments,
                    updated_at AS updatedAt, state, msgstr, msgstr_plural AS msgstrPlural
               FROM translation_units
              WHERE project_id = ? AND ${scopeClause(scope)}
              ORDER BY ordinal`,
          )
          .all(projectId, ...(scope === 'selected' ? [JSON.stringify(ids)] : [])) as {
            id: number;
            msgid: string;
            msgidPlural: string | null;
            msgctxt: string | null;
            extractedComments: string | null;
            updatedAt: string;
            state: string;
            msgstr: string | null;
            msgstrPlural: string | null;
          }[])
  ).filter((unit) => !filledIds.has(unit.id));

  const progress: TranslateProgress = {
    ...idle(),
    running: true,
    projectId,
    total: pending.length,
    filledByGlossary,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    engine: options.engine ?? 'opencode',
    model: options.model ?? null,
  };
  const controller = new AbortController();
  const { signal } = controller;
  const stop = (): void => controller.abort();

  if (pending.length === 0) {
    progress.running = false;
    progress.finishedAt = new Date().toISOString();
    return { progress, stop, settled: Promise.resolve() };
  }

  /** Which batches are out, by number, and when each went. */
  const inFlight = new Map<number, number>();
  const oldestWait = (): void => {
    progress.inFlight = inFlight.size;
    progress.waitingSince = inFlight.size === 0 ? null : Math.min(...inFlight.values());
  };

  const record = (line: string): void => {
    progress.log.push(line.length > LOG_WIDTH ? `${line.slice(0, LOG_WIDTH)}…` : line);
    if (progress.log.length > LOG_LINES) progress.log.splice(0, progress.log.length - LOG_LINES);
  };

  const project = db
    .prepare(`SELECT name, family, project_path AS projectPath, description, readme FROM projects WHERE id = ?`)
    .get(projectId) as {
    name: string | null;
    family: string | null;
    projectPath: string;
    description: string | null;
    readme: string | null;
  };

  const styleGuide = styleGuideFor(db, projectId);
  // The executable the owner set in Settings, unless the caller named one.
  const binary = options.binary ?? binaryFor(db, options.engine ?? 'opencode');
  const size = options.chunkSize ?? DEFAULT_CHUNK;

  // Only a unit still exactly as the run found it is written. The answer arrives
  // minutes after the snapshot, and an edit or approval made in between is the
  // owner's work, which a model's answer must not replace. `updated_at` has
  // one-second resolution, so state and text are compared as well.
  const store = db.prepare(
    `UPDATE translation_units
        SET msgstr = ?, msgstr_plural = ?, state = 'review', provenance = 'ai', blocked = ?,
            suggestion = NULL, provider = ?, updated_at = datetime('now')
      WHERE id = ?
        AND updated_at = ? AND state = ? AND msgstr IS ? AND msgstr_plural IS ?`,
  );
  const exceptions = db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`);
  // One row per unit the AI translated, written inside the chunk's transaction;
  // a `warn` naming the reasons when a blocking check refused the answer.
  const logUnit = db.prepare(
    `INSERT INTO system_logs (level, category, message, details) VALUES (?, 'translate', ?, ?)`,
  );
  const projectLabel = (): string => project?.name ?? project?.projectPath ?? `#${projectId}`;

  const providerOptions = { ...options, ...(binary ? { binary } : {}) };
  const { pool, priority = 0 } = options;
  const lanes = pool?.lanes ?? options.lanes ?? lanesFor(db, options.engine ?? 'opencode');
  const context = {
    styleGuide,
    project: {
      ...(project?.name ? { name: project.name } : {}),
      ...(project?.family ? { family: project.family } : {}),
      ...(project?.description ? { description: project.description } : {}),
      ...(project?.readme ? { readme: project.readme } : {}),
    },
  };
  const scopeWith = (provider: string, terms: Term[]) => ({
    context: { ...context, terms },
    provider,
    model: options.model ?? null,
    agent: options.agent,
  });

  const itemOf = (unit: (typeof pending)[number], index: number): RequestItem => {
    const note = developerNote(unit.extractedComments);
    return {
      i: index,
      s: unit.msgid,
      ...(unit.msgctxt ? { c: unit.msgctxt } : {}),
      ...(unit.msgidPlural ? { p: unit.msgidPlural } : {}),
      ...(note ? { n: note } : {}),
    };
  };

  /** The one place an answer is written, whether memory, the model or nobody was needed. */
  const storeAnswers = (
    answered: readonly { unit: (typeof pending)[number]; answer: ResponseItem; origin: 'memory' | 'model' | 'blank' }[],
    provider: string,
  ): void => {
    db.transaction(() => {
      for (const { unit, answer, origin } of answered) {
        // Mechanically repair whitespace and echoed quote escapes before quality checks
        const repaired = repairTranslationUnit(
          unit.msgid,
          answer.t,
          unit.msgidPlural ?? undefined,
          answer.tp,
        );
        const transMain = repaired.translation;
        const transPlural = repaired.translationPlural;

        // Recorded exceptions count here as they do everywhere else, or the
        // stored flag would disagree with what the panel shows.
        const overridden = new Set(
          (exceptions.all(unit.id) as { rule: string }[]).map((row) => row.rule),
        );
        const failures = checkTranslation({
          ordinal: 0,
          msgid: unit.msgid,
          ...(unit.msgidPlural ? { msgidPlural: unit.msgidPlural } : {}),
          msgstr: transMain,
          ...(transPlural ? { msgstrPlural: transPlural } : {}),
        }).filter((failure) => !overridden.has(failure.rule));

        // Stored so the review queue can filter and page on it in SQL.
        const written = store.run(
          transMain,
          transPlural ?? null,
          failures.length > 0 ? 1 : 0,
          provider,
          unit.id,
          unit.updatedAt,
          unit.state,
          unit.msgstr,
          unit.msgstrPlural,
        );

        if (written.changes === 0) {
          progress.skippedChanged += 1;
          continue;
        }
        if (failures.length > 0) progress.flagged += 1;
        else progress.translated += 1;

        // Whitespace-only strings never reached the AI, so they are not logged.
        if (origin === 'blank') continue;
        const model = progress.model ?? 'varsayılan model';
        const refused =
          failures.length > 0
            ? ` | Kalite kontrolüne takıldı: ${failures.map((f) => `[${f.rule}] ${f.message}`).join(' ')}`
            : '';
        logUnit.run(
          failures.length > 0 ? 'warn' : 'info',
          `AI çevirisi #${unit.id} (${progress.engine}/${model}, ${origin === 'memory' ? 'AI hafızası' : 'model'}, ${projectLabel()}): ${clip(unit.msgid)} → ${clip(transMain)}${refused}`,
          JSON.stringify(
            {
              unitId: unit.id,
              projectId,
              project: projectLabel(),
              source: unit.msgid,
              sourcePlural: unit.msgidPlural,
              result: transMain,
              resultPlural: transPlural ?? null,
              engine: progress.engine,
              model: progress.model,
              origin,
              blocked: failures.length > 0,
              ...(failures.length > 0 ? { failures } : {}),
            },
            null,
            2,
          ),
        );
      }
    })();
  };

  /**
   * Settle everything that needs no model, a slice at a time, and return the rest.
   * Each string is looked up with its own terms: `collectTerms` caps what it
   * returns, so a whole slice's worth would change the rules hash.
   */
  const fromMemory = async (units: typeof pending, provider: string): Promise<typeof pending> => {
    const rest: typeof pending = [];
    for (let at = 0; at < units.length; at += MEMORY_SLICE) {
      // Before the first slice too: `startTranslation` returns before any work.
      await yieldToLoop();
      if (signal.aborted) {
        record('-- durduruldu');
        return [];
      }
      db.transaction(() => {
        const answered: Parameters<typeof storeAnswers>[0][number][] = [];
        for (const unit of units.slice(at, at + MEMORY_SLICE)) {
          const item = itemOf(unit, 0);
          // Whitespace alone needs no model: its translation is the source itself.
          if (item.s.trim() === '' && (item.p === undefined || item.p.trim() === '')) {
            const answer = { i: 0, t: item.s, ...(item.p !== undefined ? { tp: item.p } : {}) };
            answered.push({ unit, answer, origin: 'blank' });
            continue;
          }
          const known = recallItem(db, projectId, item, scopeWith(provider, []));
          if (!known) rest.push(unit);
          else {
            progress.reused += 1;
            answered.push({ unit, answer: known, origin: 'memory' });
          }
        }
        storeAnswers(answered, provider);
        progress.done += answered.length;
      })();
    }
    return rest;
  };

  /** Set by the first batch that fails all its attempts. */
  let failed = false;
  const halted = (): boolean => pool?.failure() !== undefined || (failed && options.stopOnError === true);

  /** One worker's turn at one batch. Errors are the batch's, not the run's. */
  const runChunk = async (
    slice: typeof pending,
    number: number,
    totalBatches: number,
    send: TranslationProvider,
    mark: (chunk: number) => void,
  ): Promise<void> => {
    const items = slice.map(itemOf);
    /** What the memory and the model answered, over every round through the pool. */
    const known = new Map<number, ResponseItem>();
    const fresh: ResponseItem[] = [];
    let memoryScope = scopeWith(send.name, []);

    try {
      await throughPool({ pool, priority, signal, keyOf }, items, {
        lookup: (left) => {
          memoryScope = scopeWith(
            send.name,
            collectTerms(db, projectId, left.flatMap((item) => (item.p ? [item.s, item.p] : [item.s]))),
          );
          // Whatever the model has already answered under these rules is taken out
          // first: the same string turns up in project after project.
          const split = splitByMemory(db, left, memoryScope);
          progress.reused += split.known.size;
          for (const [index, answer] of split.known) known.set(index, answer);

          mark(number);
          progress.currentChunk = {
            current: number,
            total: totalBatches,
            sample: slice[0]?.msgid ? `${slice[0].msgid.slice(0, 30)}…` : undefined,
          };
          return split.ask;
        },
        send: async (ask) => {
          const batch = { items: ask, context: memoryScope.context };
          const options = {
            signal,
            beforeSend: () => {
              pool?.assertOpen();
              inFlight.set(number, Date.now());
              oldestWait();
            },
            keep: (answers: readonly ResponseItem[]) => rememberItems(db, projectId, ask, answers, memoryScope),
          };
          let first: Awaited<ReturnType<typeof askBatch>>;
          try {
            first = await askBatch(send, batch, ATTEMPTS, options);
          } catch (error) {
            // Closed before the claim ends, so whoever waits for it does not ask again.
            if (!signal.aborted) pool?.fail(error instanceof Error ? error.message : String(error));
            throw error;
          }
          const who = `${progress.engine}/${progress.model ?? 'varsayılan model'}, proje: ${projectLabel()}`;
          if (first.missing.length > 0) {
            // They stay untranslated, so a re-run covers exactly these.
            record(`-- küme ${number}: ${first.missing.length} metnin yanıtı okunamadı`);
            logMessage(db, {
              level: 'error',
              category: 'translate',
              message: `${first.missing.length} metin için okunabilir yanıt alınamadı (${who}); kalan ${first.answers.length} yanıt kullanıldı.`,
              details: {
                projectId,
                projectPath: project.projectPath,
                engine: progress.engine,
                model: progress.model,
                chunk: number,
                units: first.missing.map((item) => slice[item.i]!.id),
              },
            });
          }
          const { answers, corrected } = await correctRefused(send, batch, first.answers, {
            ...options,
            onFailure: (error, strings) => {
              if (error instanceof PoolClosed) return;
              const reason = error instanceof Error ? error.message : String(error);
              logMessage(db, {
                level: 'warn',
                category: 'translate',
                message: `Kontrole takılan ${strings} çeviri düzelttirilemedi (${who}): ${reason}`,
                details: { projectId, engine: progress.engine, model: progress.model, chunk: number, error: reason },
              });
            },
          });
          if (corrected > 0) record(`-- küme ${number}: ${corrected} çeviri düzelttirildi`);
          fresh.push(...answers);
        },
      });
      // The model answered the trimmed string; the unit's own shape goes back on.
      const shaped = reshape(items, fresh);
      storeAnswers(
        items.flatMap((item, index) => {
          const memory = known.get(item.i);
          const answer = memory ?? shaped.find((a) => a.i === item.i);
          return answer ? [{ unit: slice[index]!, answer, origin: memory ? 'memory' as const : 'model' as const }] : [];
        }),
        send.name,
      );
    } catch (error) {
      // The units stay untranslated, so a re-run covers exactly this batch.
      // Stopping lands here too, and is not a failure to report.
      if (signal.aborted) {
        record('-- durduruldu');
        return;
      }
      // Another run's failure closed the pool: nothing of this batch's own went wrong.
      if (error instanceof PoolClosed) return;
      failed = true;
      record(`-- küme ${number} başarısız`);
      const message = error instanceof Error ? error.message : String(error);
      progress.errors.push({ chunk: number, message });
      // AGENTS.md: a model failure is recorded, not only held in memory.
      logMessage(db, {
        level: 'error',
        category: 'translate',
        message: `Çeviri kümesi ${number}/${totalBatches} başarısız (${progress.engine}/${progress.model ?? 'varsayılan model'}, proje: ${projectLabel()}): ${message}`,
        details: {
          projectId,
          projectPath: project.projectPath,
          engine: progress.engine,
          model: progress.model,
          chunk: number,
          units: slice.map((unit) => unit.id),
          error: message,
        },
      });
    } finally {
      inFlight.delete(number);
      oldestWait();
      if (progress.currentChunk?.current === number) progress.currentChunk = null;
      progress.done = Math.min(progress.done + slice.length, pending.length);
    }
  };

  let batchTotal = 0;
  const sendAll = async (units: typeof pending): Promise<void> => {
    const batches = chunk(units, size, options.chunkChars ?? DEFAULT_CHUNK_CHARS);
    const before = batchTotal;
    batchTotal += batches.length;

    await inLanes(
      batches,
      { lanes, staggerMs: pool ? 0 : (options.staggerMs ?? STAGGER_MS), signal, halted },
      () => {
        const current = { chunk: 0 };
        const watch = (line: string): void => record(`#${current.chunk} ${line}`);
        const send = options.provider ?? providerFor(providerOptions, watch);
        return (batch, index) =>
          runChunk(batch, before + index + 1, batchTotal, send, (chunk) => (current.chunk = chunk));
      },
    );
  };

  const settled = (async () => {
    try {
      // For its name only; constructing a provider starts no process.
      const provider = (options.provider ?? providerFor(providerOptions, () => {})).name;
      const rest = await fromMemory(pending, provider);
      // A question asked twice in one run is paid for once: the repeats wait for
      // the first one's answer to reach the memory.
      const { leaders, followers } = splitRepeats(rest, (unit) => keyOf(itemOf(unit, 0)));
      await sendAll(leaders);
      if (!signal.aborted && !halted()) await sendAll(await fromMemory(followers, provider));
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      progress.errors.push({ chunk: 0, message });
      logMessage(db, {
        level: 'error',
        category: 'translate',
        message: `Çeviri çalışması başarısız (${progress.engine}/${progress.model ?? 'varsayılan model'}, proje: ${projectLabel()}): ${message}`,
        details: { projectId, engine: progress.engine, model: progress.model, error: message },
      });
    } finally {
      progress.inFlight = 0;
      progress.waitingSince = null;
      progress.currentChunk = null;
      progress.running = false;
      progress.finishedAt = new Date().toISOString();
    }
  })().catch(() => undefined);

  return { progress, stop, settled };
}

/** A string cut for a log line; the full text is in the row's details. */
const clip = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}…` : text);

/**
 * Offer the untranslated units a run covers to the glossary stores first.
 * Waiting units are not offered: they already carry a translation. Returns how
 * many were filled.
 */
function fillFromGlossary(
  db: Db,
  projectId: number,
  scope: TranslateScope,
  ids: readonly number[],
  ambiguous: TranslateOptions['ambiguous'],
): { filled: number; filledIds: Set<number> } {
  const filledIds = new Set<number>();
  if (scope === 'waiting' || (scope === 'selected' && ids.length === 0)) return { filled: 0, filledIds };

  const untranslated = db
    .prepare(
      `SELECT id FROM translation_units
        WHERE project_id = ? AND state = 'untranslated'
          ${scope === 'selected' ? 'AND id IN (SELECT value FROM json_each(?))' : ''}`,
    )
    .all(projectId, ...(scope === 'selected' ? [JSON.stringify(ids)] : [])) as { id: number }[];

  let filled = 0;
  for (let at = 0; at < untranslated.length; at += 500) {
    const slice = untranslated.slice(at, at + 500).map((row) => row.id);
    filled += applyGlossary(db, projectId, {
      ids: slice,
      state: 'review',
      fallbackAnyTag: true,
      ambiguous,
    }).filled;
    // Whatever left `untranslated` was filled; the run must not send it on to the
    // model, which for the `selected` and `all` scopes would overwrite it.
    for (const row of db
      .prepare(
        `SELECT id FROM translation_units
          WHERE id IN (SELECT value FROM json_each(?)) AND state <> 'untranslated'`,
      )
      .all(JSON.stringify(slice)) as { id: number }[]) {
      filledIds.add(row.id);
    }
  }
  return { filled, filledIds };
}

/** A turn of the event loop, so requests and a stop are served. */
export const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Resolve after `ms`, or at once if the run has been stopped. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/**
 * Work through `batches` with up to `lanes` of them out at once, the lanes
 * starting `staggerMs` apart. No batch is claimed after a stop or once `halted`;
 * those already claimed are awaited. `open` sets up one lane and returns its
 * work, which must not throw: a rejection would leave the other lanes running.
 */
export async function inLanes<T>(
  batches: readonly T[],
  options: { lanes: number; staggerMs: number; signal?: AbortSignal | undefined; halted: () => boolean },
  open: () => (batch: T, index: number) => Promise<void>,
): Promise<void> {
  const { signal, halted } = options;
  let next = 0;
  const worker = async (lane: number): Promise<void> => {
    await pause(lane * options.staggerMs, signal);
    if (signal?.aborted || halted() || next >= batches.length) return;
    const work = open();
    while (!signal?.aborted && !halted()) {
      const mine = next;
      next += 1;
      if (mine >= batches.length) return;
      await work(batches[mine]!, mine);
    }
  };
  const count = Math.max(1, Math.min(options.lanes, batches.length));
  await Promise.all(Array.from({ length: count }, (_, lane) => worker(lane)));
}

/** The first of each key, and every later one with the same key. */
export function splitRepeats<T>(all: readonly T[], keyFor: (entry: T) => string): { leaders: T[]; followers: T[] } {
  const seen = new Set<string>();
  const leaders: T[] = [];
  const followers: T[] = [];
  for (const entry of all) {
    const key = keyFor(entry);
    (seen.has(key) ? followers : leaders).push(entry);
    seen.add(key);
  }
  return { leaders, followers };
}

/** The `WHERE` a scope stands for. `all` needs none. */
function scopeClause(scope: TranslateScope): string {
  switch (scope) {
    case 'untranslated':
      return `state = 'untranslated'`;
    case 'waiting':
      return `state = 'review'`;
    case 'selected':
      // One JSON parameter, so no number of picked rows can hit the host-parameter limit.
      return `id IN (SELECT value FROM json_each(?))`;
    case 'all':
      return '1 = 1';
  }
}

import type { Db } from '../db/open.ts';
import { checkTranslation } from '../quality/check.ts';
import { logMessage } from '../db/logs.ts';
import { badRequest, conflict, markLogged } from './errors.ts';
import { startJob } from './jobs.ts';

export interface MultiSearchQuery {
  projectIds?: number[] | undefined;
  sourceText?: string | undefined;
  findText: string;
  replaceText?: string | undefined;
  caseSensitive?: boolean | undefined;
  targetScope?: 'all' | 'singular' | 'plural' | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface MultiSearchMatch {
  id: number;
  projectId: number;
  projectName: string;
  projectSlug: string;
  msgid: string;
  msgidPlural: string | null;
  msgstr: string;
  msgstrPlural: string | null;
  proposedMsgstr: string;
  proposedMsgstrPlural: string | null;
  state: string;
}

export interface MultiSearchResult {
  total: number;
  projectCount: number;
  matches: MultiSearchMatch[];
}

export interface MultiReplaceExecuteRequest {
  unitIds?: number[] | undefined;
  projectIds?: number[] | undefined;
  sourceText?: string | undefined;
  findText: string;
  replaceText: string;
  caseSensitive?: boolean | undefined;
  targetScope?: 'all' | 'singular' | 'plural' | undefined;
}

export interface MultiReplaceExecuteResult {
  matched: number;
  changed: number;
  blocked: number;
  /** Of those written, how many ended up empty and went back to untranslated. */
  cleared: number;
  projectCount: number;
  /** Requested rows that were not rewritten because they no longer match (changed, emptied or removed since the preview). */
  skipped: number;
}

/** Candidates read per round when a replace walks every match, so none are held at once. */
const BATCH = 1000;

/**
 * A global regex that matches `pattern` literally and case-insensitively by
 * Turkish rules: `İ` pairs with `i` and `I` with `ı` (`İnsan` equals `insan`,
 * `Insan` does not). The `i` flag is deliberately not used: it would fold `I`
 * to `i` as well. Every other letter matches both of its cases.
 */
export function turkishRegex(pattern: string): RegExp {
  let source = '';
  for (const ch of pattern) {
    if (ch === 'i' || ch === 'İ') source += '[iİ]';
    else if (ch === 'ı' || ch === 'I') source += '[ıI]';
    else {
      const lower = ch.toLowerCase();
      const upper = ch.toUpperCase();
      const forms = new Set([ch]);
      if ([...lower].length === 1) forms.add(lower);
      if ([...upper].length === 1) forms.add(upper);
      // `-` is a syntax character only inside a class, and `\\-` outside one is an
      // invalid escape under the `u` flag ("e-posta" used to throw).
      const escape = (form: string, inClass: boolean): string =>
        form.replace(inClass ? /[.*+?^${}()|[\]\\\-]/g : /[.*+?^${}()|[\]\\]/g, '\\$&');
      source += forms.size === 1 ? escape(ch, false) : `[${[...forms].map((form) => escape(form, true)).join('')}]`;
    }
  }
  return new RegExp(source, 'gu');
}

/**
 * A function that replaces `find` with `replace` literally.
 *
 * `String.prototype.replace` reads `$&`, `$$`, `` $` `` and `$'` in a replacement
 * string as patterns; a function replacer returns its result as typed, which is
 * what a "literal" replacement means.
 */
export function createReplacer(
  find: string,
  replace: string,
  caseSensitive: boolean,
): (text: string) => string {
  if (caseSensitive) {
    return (text: string) => text.replaceAll(find, () => replace);
  }
  const regex = turkishRegex(find);
  return (text: string) => text.replace(regex, () => replace);
}

type Scope = 'all' | 'singular' | 'plural';

/**
 * The `WHERE` that selects candidate units for a query. A prefilter: the exact
 * answer is whether replacing changes the text, which `propose` decides.
 * Case-sensitive search uses `instr`, a byte comparison, where `LIKE` would fold
 * ASCII case and treat `%` and `_` in the text as wildcards.
 */
function candidateWhere(query: {
  projectIds?: number[] | undefined;
  sourceText?: string | undefined;
  findText: string;
  caseSensitive?: boolean | undefined;
  targetScope?: Scope | undefined;
}): { where: string; params: unknown[] } {
  const caseSensitive = query.caseSensitive === true;
  const targetScope = query.targetScope ?? 'all';
  const findText = query.findText;

  const whereClauses: string[] = ["u.msgstr IS NOT NULL AND u.msgstr <> ''"];
  const params: unknown[] = [];

  if (query.projectIds && query.projectIds.length > 0) {
    whereClauses.push(`u.project_id IN (SELECT value FROM json_each(?))`);
    params.push(JSON.stringify(query.projectIds));
  }

  if (query.sourceText && query.sourceText.trim()) {
    const src = query.sourceText.trim();
    // The source is English: `fold` there, and `instr` (bytes) when case-sensitive.
    if (caseSensitive) {
      whereClauses.push(
        `(instr(u.msgid, ?) > 0 OR (u.msgid_plural IS NOT NULL AND instr(u.msgid_plural, ?) > 0))`,
      );
    } else {
      whereClauses.push(
        `(instr(fold(u.msgid), fold(?)) > 0 OR (u.msgid_plural IS NOT NULL AND instr(fold(u.msgid_plural), fold(?)) > 0))`,
      );
    }
    params.push(src, src);
  }

  const singular = caseSensitive ? `instr(u.msgstr, ?) > 0` : `instr(fold_tr(u.msgstr), fold_tr(?)) > 0`;
  const plural = caseSensitive
    ? `(u.msgstr_plural IS NOT NULL AND instr(u.msgstr_plural, ?) > 0)`
    : `(u.msgstr_plural IS NOT NULL AND instr(fold_tr(u.msgstr_plural), fold_tr(?)) > 0)`;

  if (targetScope === 'singular') {
    whereClauses.push(singular);
    params.push(findText);
  } else if (targetScope === 'plural') {
    whereClauses.push(plural);
    params.push(findText);
  } else {
    whereClauses.push(`(${singular} OR ${plural})`);
    params.push(findText, findText);
  }

  return { where: whereClauses.join(' AND '), params };
}

interface CandidateRow {
  id: number;
  projectId: number;
  msgid: string;
  msgidPlural: string | null;
  msgstr: string;
  msgstrPlural: string | null;
}

/** What replacing would turn a unit's translations into, honouring the target scope. */
function propose(
  row: { msgstr: string; msgstrPlural: string | null },
  replacer: (text: string) => string,
  targetScope: Scope,
): { msgstr: string; msgstrPlural: string | null; changed: boolean } {
  const msgstr = targetScope !== 'plural' ? replacer(row.msgstr) : row.msgstr;
  const msgstrPlural =
    targetScope !== 'singular' && row.msgstrPlural ? replacer(row.msgstrPlural) : row.msgstrPlural;
  return {
    msgstr,
    msgstrPlural,
    changed: !(msgstr === row.msgstr && msgstrPlural === row.msgstrPlural),
  };
}

/**
 * Searches translation units across projects with optional sourceText (msgid) condition.
 *
 * Candidates are streamed and verified one at a time, keeping only the id and
 * project of those that really change, so memory does not grow with the matches;
 * only the requested page is then read back in full, by id.
 */
export function searchMultiProjectUnits(
  db: Db,
  query: MultiSearchQuery,
): MultiSearchResult {
  if (!query.findText || query.findText.trim() === '') {
    return { total: 0, projectCount: 0, matches: [] };
  }

  const replaceText = query.replaceText ?? '';
  const caseSensitive = query.caseSensitive === true;
  const targetScope = query.targetScope ?? 'all';
  const replacer = createReplacer(query.findText, replaceText, caseSensitive);
  const { where, params } = candidateWhere(query);

  // Ordered the way the results are shown, so the verified list can be sliced.
  const candidates = db
    .prepare(
      `SELECT u.id, u.project_id AS projectId, u.msgstr, u.msgstr_plural AS msgstrPlural
         FROM translation_units u
         JOIN projects p ON p.id = u.project_id
        WHERE ${where}
        ORDER BY p.name ASC, u.id ASC`,
    )
    .iterate(...params) as IterableIterator<{
    id: number;
    projectId: number;
    msgstr: string;
    msgstrPlural: string | null;
  }>;

  const verified: number[] = [];
  const projectSet = new Set<number>();
  for (const row of candidates) {
    if (!propose(row, replacer, targetScope).changed) continue;
    verified.push(row.id);
    projectSet.add(row.projectId);
  }

  const limit = Math.max(0, Math.floor(query.limit ?? 100));
  const offset = Math.max(0, Math.floor(query.offset ?? 0));
  const pageIds = verified.slice(offset, offset + limit);

  const rows =
    pageIds.length === 0
      ? []
      : (db
          .prepare(
            `SELECT u.id, u.project_id AS projectId, p.name AS projectName,
                    p.slug AS projectSlug, p.project_path AS projectPath,
                    u.msgid, u.msgid_plural AS msgidPlural,
                    u.msgstr, u.msgstr_plural AS msgstrPlural, u.state
               FROM translation_units u
               JOIN projects p ON p.id = u.project_id
              WHERE u.id IN (SELECT value FROM json_each(?))
              ORDER BY p.name ASC, u.id ASC`,
          )
          .all(JSON.stringify(pageIds)) as Array<{
          id: number;
          projectId: number;
          projectName: string | null;
          projectSlug: string | null;
          projectPath: string;
          msgid: string;
          msgidPlural: string | null;
          msgstr: string;
          msgstrPlural: string | null;
          state: string;
        }>);

  const matches: MultiSearchMatch[] = rows.map((row) => {
    const proposed = propose(row, replacer, targetScope);
    return {
      id: row.id,
      projectId: row.projectId,
      projectName: row.projectName || row.projectSlug || row.projectPath,
      projectSlug: row.projectSlug || '',
      msgid: row.msgid,
      msgidPlural: row.msgidPlural,
      msgstr: row.msgstr,
      msgstrPlural: row.msgstrPlural,
      proposedMsgstr: proposed.msgstr,
      proposedMsgstrPlural: proposed.msgstrPlural,
      state: row.state,
    };
  });

  return { total: verified.length, projectCount: projectSet.size, matches };
}

interface Applied {
  cleared: boolean;
  blocked: boolean;
}

/**
 * The per-row write shared by the synchronous and the background replace: re-derives
 * the new text from the row as it is NOW (so a row edited since the preview that no
 * longer contains the text is left alone), applies the quality checks, and writes.
 * Returns `null` when the row does not change.
 */
function createApplier(db: Db, request: MultiReplaceExecuteRequest): (row: CandidateRow) => Applied | null {
  const targetScope = request.targetScope ?? 'all';
  const replacer = createReplacer(
    request.findText,
    request.replaceText ?? '',
    request.caseSensitive === true,
  );
  const write = db.prepare(
    `UPDATE translation_units
        SET msgstr = ?, msgstr_plural = ?, state = 'review', blocked = ?,
            provenance = 'human', suggestion = NULL, updated_at = datetime('now')
      WHERE id = ?`,
  );
  // Same as `saveUnit` with an empty translation: back to untranslated.
  const clear = db.prepare(
    `UPDATE translation_units
        SET msgstr = NULL, msgstr_plural = NULL, state = 'untranslated',
            provenance = NULL, glossary_entry_id = NULL, blocked = 0, suggestion = NULL,
            updated_at = datetime('now')
      WHERE id = ?`,
  );
  const exceptions = db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`);

  return (row) => {
    const next = propose(row, replacer, targetScope);
    if (!next.changed) return null;

    if (next.msgstr === '') {
      clear.run(row.id);
      return { cleared: true, blocked: false };
    }

    const overridden = new Set((exceptions.all(row.id) as { rule: string }[]).map((e) => e.rule));
    const blocking = checkTranslation({
      ordinal: 0,
      msgid: row.msgid,
      ...(row.msgidPlural ? { msgidPlural: row.msgidPlural } : {}),
      msgstr: next.msgstr,
      ...(next.msgstrPlural ? { msgstrPlural: next.msgstrPlural } : {}),
    }).filter((failure) => !overridden.has(failure.rule));

    write.run(next.msgstr, next.msgstrPlural, blocking.length === 0 ? 0 : 1, row.id);
    return { cleared: false, blocked: blocking.length > 0 };
  };
}

const ROW_COLUMNS = `u.id, u.project_id AS projectId, u.msgid, u.msgid_plural AS msgidPlural,
                u.msgstr, u.msgstr_plural AS msgstrPlural`;

function validate(request: MultiReplaceExecuteRequest): void {
  if (!request.findText || request.findText === '') {
    throw badRequest('Aranacak metin boş olamaz.');
  }
}

/**
 * Executes find and replace synchronously, optionally restricted to specific
 * unitIds and/or projectIds, all inside ONE transaction. The HTTP route does not
 * use this (it runs `startMultiReplace`, batched, so progress can be polled); it
 * stays for callers that want all-or-nothing.
 *
 * Without `unitIds` it walks every matching unit — in id order, in batches, once
 * each — so there is no cap to silently stop at and a replacement that still
 * contains the search text is not applied twice. An empty `unitIds` list replaces
 * nothing (it never means "everything").
 */
export function executeMultiProjectReplace(
  db: Db,
  request: MultiReplaceExecuteRequest,
): MultiReplaceExecuteResult {
  validate(request);

  const hasIds = request.unitIds !== undefined;
  const unique = hasIds ? [...new Set(request.unitIds)] : [];
  const projectFilter =
    request.projectIds && request.projectIds.length > 0
      ? ` AND u.project_id IN (SELECT value FROM json_each(?))`
      : '';
  const projectParams = projectFilter ? [JSON.stringify(request.projectIds)] : [];

  const nextBatch = hasIds
    ? db.prepare(
        `SELECT ${ROW_COLUMNS}
           FROM translation_units u
          WHERE u.id IN (SELECT value FROM json_each(?)) AND u.id > ?
            AND u.msgstr IS NOT NULL AND u.msgstr <> ''${projectFilter}
          ORDER BY u.id LIMIT ${BATCH}`,
      )
    : null;
  const { where, params } = candidateWhere(request);
  const nextMatch = hasIds
    ? null
    : db.prepare(
        `SELECT ${ROW_COLUMNS}
           FROM translation_units u
          WHERE ${where} AND u.id > ?
          ORDER BY u.id LIMIT ${BATCH}`,
      );
  const apply = createApplier(db, request);

  return db.transaction((): MultiReplaceExecuteResult => {
    let matched = 0;
    let changed = 0;
    let blocked = 0;
    let cleared = 0;
    const projectSet = new Set<number>();
    let last = 0;

    for (;;) {
      const batch = (
        nextBatch
          ? nextBatch.all(JSON.stringify(unique), last, ...projectParams)
          : nextMatch!.all(...params, last)
      ) as CandidateRow[];
      if (batch.length === 0) break;

      for (const row of batch) {
        last = row.id;
        const applied = apply(row);
        if (!applied) continue;
        matched += 1;
        changed += 1;
        projectSet.add(row.projectId);
        if (applied.cleared) cleared += 1;
        if (applied.blocked) blocked += 1;
      }
    }

    return {
      matched,
      changed,
      blocked,
      cleared,
      projectCount: projectSet.size,
      skipped: hasIds ? unique.length - matched : 0,
    };
  })();
}

// ---------------------------------------------------------------------------
// Background replace with progress
// ---------------------------------------------------------------------------

/** Rows rewritten per transaction by the background replace. */
export const REPLACE_BATCH = 200;

export interface MultiReplaceProjectProgress {
  projectId: number;
  name: string;
  done: number;
  total: number;
}

export interface MultiReplaceProgress {
  state: 'running' | 'done' | 'failed';
  total: number;
  done: number;
  remaining: number;
  /** The project / entry of the batch being rewritten (or the last one, once finished). */
  currentProject: string | null;
  currentEntry: string | null;
  projects: MultiReplaceProjectProgress[];
  /** Counters of the rows handled so far; complete when `state` is `done`. */
  result: MultiReplaceExecuteResult;
  error?: string;
}

interface Target {
  id: number;
  projectId: number;
  name: string;
}

const yieldToLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

const NAME = `COALESCE(NULLIF(p.name, ''), NULLIF(p.slug, ''), p.project_path)`;

/** The rows a replace will visit, in project-name / id order, with their project. */
function collectTargets(db: Db, request: MultiReplaceExecuteRequest): { targets: Target[]; skipped: number } {
  if (request.unitIds !== undefined) {
    const unique = [...new Set(request.unitIds)];
    const projectFilter =
      request.projectIds && request.projectIds.length > 0
        ? ` AND u.project_id IN (SELECT value FROM json_each(?))`
        : '';
    const targets = db
      .prepare(
        `SELECT u.id, u.project_id AS projectId, ${NAME} AS name
           FROM translation_units u
           JOIN projects p ON p.id = u.project_id
          WHERE u.id IN (SELECT value FROM json_each(?))${projectFilter}
          ORDER BY name ASC, u.id ASC`,
      )
      .all(JSON.stringify(unique), ...(projectFilter ? [JSON.stringify(request.projectIds)] : [])) as Target[];
    // Ids outside the allowed projects, or no longer existing, are skipped up front.
    return { targets, skipped: unique.length - targets.length };
  }

  const replacer = createReplacer(
    request.findText,
    request.replaceText ?? '',
    request.caseSensitive === true,
  );
  const targetScope = request.targetScope ?? 'all';
  const { where, params } = candidateWhere(request);
  const rows = db
    .prepare(
      `SELECT u.id, u.project_id AS projectId, ${NAME} AS name,
              u.msgstr, u.msgstr_plural AS msgstrPlural
         FROM translation_units u
         JOIN projects p ON p.id = u.project_id
        WHERE ${where}
        ORDER BY name ASC, u.id ASC`,
    )
    .iterate(...params) as IterableIterator<Target & { msgstr: string; msgstrPlural: string | null }>;
  const targets: Target[] = [];
  for (const row of rows) {
    if (propose(row, replacer, targetScope).changed) {
      targets.push({ id: row.id, projectId: row.projectId, name: row.name });
    }
  }
  return { targets, skipped: 0 };
}

/**
 * The replace as a background job: the same rewrite as `executeMultiProjectReplace`,
 * but in batches so a poll can be answered between them.
 *
 * ATOMICITY: because better-sqlite3 is synchronous, one transaction over the whole
 * replace would freeze the server for its duration. Each batch (`batchSize` rows,
 * default 200) is therefore its own transaction and the event loop is yielded
 * (`setImmediate`) between batches. A failure stops the job: the batch that failed
 * is rolled back, earlier batches stay replaced, the error says how many rows were
 * already replaced, and an `error` row goes to system_logs.
 *
 * `progress` is updated in place (and `onProgress` called) so a poller sees it.
 */
export async function runMultiReplace(
  db: Db,
  request: MultiReplaceExecuteRequest,
  progress: MultiReplaceProgress,
  options: { batchSize?: number; onProgress?: (snapshot: MultiReplaceProgress) => void } = {},
): Promise<MultiReplaceExecuteResult> {
  const batchSize = Math.max(1, Math.floor(options.batchSize ?? REPLACE_BATCH));
  const notify = (): void => options.onProgress?.(structuredClone(progress));
  const apply = createApplier(db, request);
  const entry = db.prepare(`SELECT msgid FROM translation_units WHERE id = ?`);
  const slice = db.prepare(
    `SELECT ${ROW_COLUMNS} FROM translation_units u
      WHERE u.id IN (SELECT value FROM json_each(?)) AND u.msgstr IS NOT NULL AND u.msgstr <> ''`,
  );

  try {
    await yieldToLoop(); // let the caller register the job before anything is read
    const { targets, skipped: skippedUpFront } = collectTargets(db, request);

    const byProject = new Map<number, MultiReplaceProjectProgress>();
    for (const t of targets) {
      const p = byProject.get(t.projectId);
      if (p) p.total += 1;
      else byProject.set(t.projectId, { projectId: t.projectId, name: t.name, done: 0, total: 1 });
    }
    progress.projects = [...byProject.values()];
    progress.total = targets.length;
    progress.remaining = targets.length;
    progress.result.skipped = skippedUpFront;
    notify();

    const touched = new Set<number>();
    for (let at = 0; at < targets.length; at += batchSize) {
      const batch = targets.slice(at, at + batchSize);
      const first = batch[0]!;
      progress.currentProject = first.name;
      progress.currentEntry = (entry.get(first.id) as { msgid: string } | undefined)?.msgid ?? null;
      notify();
      await yieldToLoop();

      const done = db.transaction(() => {
        // Read inside the transaction, after the yield: nothing edited meanwhile is overwritten from a stale copy.
        const rows = new Map(
          (slice.all(JSON.stringify(batch.map((t) => t.id))) as CandidateRow[]).map((r) => [r.id, r]),
        );
        let matched = 0;
        let blocked = 0;
        let cleared = 0;
        let skipped = 0;
        for (const t of batch) {
          const row = rows.get(t.id);
          const applied = row ? apply(row) : null;
          if (!applied) {
            skipped += 1;
            continue;
          }
          matched += 1;
          touched.add(t.projectId);
          if (applied.cleared) cleared += 1;
          if (applied.blocked) blocked += 1;
        }
        // Counters move only once the batch is committed (a throw above leaves them untouched).
        return { matched, blocked, cleared, skipped };
      })();

      progress.result.matched += done.matched;
      progress.result.changed += done.matched;
      progress.result.blocked += done.blocked;
      progress.result.cleared += done.cleared;
      progress.result.skipped += done.skipped;
      progress.result.projectCount = touched.size;
      for (const t of batch) byProject.get(t.projectId)!.done += 1;
      progress.done += batch.length;
      progress.remaining = progress.total - progress.done;
      const lastRow = batch[batch.length - 1]!;
      progress.currentProject = lastRow.name;
      notify();
    }

    progress.state = 'done';
    progress.currentProject = null;
    progress.currentEntry = null;
    notify();
    return progress.result;
  } catch (problem) {
    const reason = problem instanceof Error ? problem.message : String(problem);
    const message = `Toplu değiştirme durdu: ${reason} (${progress.result.changed} satır zaten değiştirilmişti, kalanlar dokunulmadı).`;
    progress.state = 'failed';
    progress.error = message;
    logMessage(db, {
      level: 'error',
      category: 'multi_replace',
      message,
      details: { done: progress.done, total: progress.total, changed: progress.result.changed },
    });
    notify();
    throw markLogged(new Error(message));
  }
}

/** A fresh, empty progress record for `runMultiReplace`. */
export function createProgress(): MultiReplaceProgress {
  return {
    state: 'running',
    total: 0,
    done: 0,
    remaining: 0,
    currentProject: null,
    currentEntry: null,
    projects: [],
    result: { matched: 0, changed: 0, blocked: 0, cleared: 0, projectCount: 0, skipped: 0 },
  };
}

const registry = new Map<string, MultiReplaceProgress>();
const KEEP_PROGRESS = 16;
let running = false;

/**
 * Validates the request and starts the replace as a job (see `jobs.ts`). Returns the
 * job ticket; `getMultiReplaceProgress(ticket)` is what the panel polls. Only one
 * replace runs at a time.
 */
export function startMultiReplace(
  db: Db,
  request: MultiReplaceExecuteRequest,
  options: { batchSize?: number; onProgress?: (snapshot: MultiReplaceProgress) => void } = {},
): { job: string } {
  validate(request);
  if (running) throw conflict('Başka bir toplu değiştirme sürüyor; bitmesini bekleyin.');

  const progress = createProgress();
  running = true;
  const job = startJob(async () => {
    try {
      return await runMultiReplace(db, request, progress, options);
    } finally {
      running = false;
    }
  });
  registry.set(job, progress);
  while (registry.size > KEEP_PROGRESS) registry.delete(registry.keys().next().value!);
  return { job };
}

export function getMultiReplaceProgress(job: string): MultiReplaceProgress | undefined {
  const progress = registry.get(job);
  return progress ? structuredClone(progress) : undefined;
}

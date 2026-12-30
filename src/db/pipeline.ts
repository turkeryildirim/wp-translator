/**
 * The persisted progress of the queue and completer runs (`pipeline_*`), the only
 * module that reads or writes it. Only the latest run of each kind is kept.
 *
 * Progress is a record beside the work, never a condition for it: callers go
 * through `progressWriter`, which swallows a failed write. The one exception is
 * `markUploadSending`, written before an irreversible upload; it throws.
 */
import type { Db } from './open.ts';
import { logMessage } from './logs.ts';

export type PipelineKind = 'completion' | 'queue';
export type RunStatus = 'running' | 'stopped' | 'done' | 'error';
export type ProjectStatus = 'queued' | 'working' | 'done' | 'skipped' | 'failed' | 'unverified';
export type SubStatus =
  | 'queued'
  | 'imported'
  | 'translating'
  | 'ready'
  | 'sending'
  | 'sent'
  | 'failed'
  | 'skipped'
  | 'unverified';

/** In listing order; the position is the `rank` column of migration 28. */
export const PROJECT_STATUSES: readonly ProjectStatus[] = ['working', 'unverified', 'failed', 'queued', 'done', 'skipped'];
/** What a resume processes. */
const RESUMABLE: readonly ProjectStatus[] = ['working', 'failed', 'queued'];

export const INTERRUPTED_NOTE = 'Uygulama kapandığı için çalışma yarıda kaldı.';

/** Which sub-project row: a completion sub-project, or a queue's (sub-project, waiting|fuzzy). */
export interface SubRef {
  projectId: number;
  path: string;
  queueStatus?: 'waiting' | 'fuzzy' | undefined;
}

export interface NewProject {
  projectPath: string;
  family: 'plugin' | 'theme' | 'patterns';
  slug: string;
  name: string;
  url: string;
  /** Completion card data a resume rebuilds the card from. */
  side?: 'stable' | 'dev' | undefined;
  readExports?: boolean | undefined;
  percent?: number | undefined;
  effectivePercent?: number | undefined;
  remaining?: number | undefined;
  waiting?: number | undefined;
}

export interface SubCounts {
  current: number;
  waiting: number;
  fuzzy: number;
  untranslated: number;
}

export interface Counters {
  workTotal: number;
  workDone: number;
  sent: number;
  approved: number;
  rejected: number;
  updated: number;
  left: number;
  dropped: number;
}

export interface PipelineSubProject extends SubCounts, Counters {
  projectPath: string;
  queueStatus: 'waiting' | 'fuzzy' | null;
  status: SubStatus;
}

export interface PipelineProject extends Counters {
  id: number;
  projectPath: string;
  family: 'plugin' | 'theme' | 'patterns';
  slug: string;
  name: string;
  url: string;
  status: ProjectStatus;
  note: string | null;
  stringsTotal: number | null;
  percent: number;
  percentBefore: number | null;
  percentAfter: number | null;
  subProjects: PipelineSubProject[];
}

export interface PipelineRun {
  id: string;
  kind: PipelineKind;
  status: RunStatus;
  config: Record<string, unknown>;
  error: string | null;
  createdAt: string;
  updatedAt: string;
  finishedAt: string | null;
}

export interface PipelineView {
  run:
    | (PipelineRun & { resumable: boolean; resumableCount: number; counts: Record<ProjectStatus, number> })
    | null;
  /** Projects matching the status filter. */
  total: number;
  projects: PipelineProject[];
}

/** 0..100, or null when there is nothing to measure against. */
export const clampPercent = (part: number, whole: number): number | null =>
  whole > 0 ? Math.min(100, Math.max(0, (100 * part) / whole)) : null;

/** Runs a progress write; a failure is logged once per writer and otherwise ignored. */
export type ProgressWriter = (write: () => void) => void;

export function progressWriter(db: Db, category: 'completion' | 'queue_worker', runId: string): ProgressWriter {
  let warned = false;
  return (write) => {
    try {
      db.transaction(write)();
    } catch (err: unknown) {
      if (warned) return;
      warned = true;
      try {
        logMessage(db, {
          level: 'error',
          category,
          message: `İlerleme kaydı yazılamadı; çalışma sürüyor, "İşlemdeki Projeler" eksik kalabilir: ${err instanceof Error ? err.message : String(err)}`,
          details: { runId },
        });
      } catch {
        // The log is the same database; nothing else can be done.
      }
    }
  };
}

const touch = (db: Db, runId: string): void => {
  db.prepare(`UPDATE pipeline_runs SET updated_at = datetime('now') WHERE id = ?`).run(runId);
};

export function addProjects(db: Db, runId: string, projects: readonly NewProject[]): void {
  const insert = db.prepare(
    `INSERT INTO pipeline_projects
       (run_id, ordinal, project_path, family, slug, name, url, side, read_exports,
        card_percent, effective_percent, remaining, waiting)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  projects.forEach((p, ordinal) => {
    insert.run(
      runId, ordinal, p.projectPath, p.family, p.slug, p.name, p.url, p.side ?? null, p.readExports ? 1 : 0,
      p.percent ?? null, p.effectivePercent ?? null, p.remaining ?? null, p.waiting ?? null,
    );
  });
}

/** A new run of a kind, forgetting the previous one. */
export function replaceRun(
  db: Db,
  run: { id: string; kind: PipelineKind; config: Record<string, unknown>; projects?: readonly NewProject[] },
): void {
  db.transaction(() => {
    db.prepare(`DELETE FROM pipeline_runs WHERE kind = ?`).run(run.kind);
    db.prepare(`INSERT INTO pipeline_runs (id, kind, status, config) VALUES (?, ?, 'running', ?)`).run(
      run.id,
      run.kind,
      JSON.stringify(run.config),
    );
    addProjects(db, run.id, run.projects ?? []);
  })();
}

export function getRun(db: Db, kind: PipelineKind): PipelineRun | null {
  const row = db
    .prepare(
      `SELECT id, kind, status, config, error, created_at AS createdAt, updated_at AS updatedAt,
              finished_at AS finishedAt
         FROM pipeline_runs WHERE kind = ?`,
    )
    .get(kind) as (Omit<PipelineRun, 'config'> & { config: string }) | undefined;
  if (!row) return null;
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(row.config) as Record<string, unknown>;
  } catch {
    // An unreadable config leaves the defaults.
  }
  return { ...row, config };
}

/** A resume takes the stored run up again, under the same id. */
export function reopenRun(db: Db, runId: string, config: Record<string, unknown>): void {
  db.prepare(
    `UPDATE pipeline_runs
        SET status = 'running', config = ?, error = NULL, finished_at = NULL, updated_at = datetime('now')
      WHERE id = ?`,
  ).run(JSON.stringify(config), runId);
}

export interface StoredProject extends Required<Pick<NewProject, 'projectPath' | 'family' | 'slug' | 'name' | 'url'>> {
  id: number;
  status: ProjectStatus;
  side: 'stable' | 'dev' | null;
  readExports: number;
  percent: number | null;
  effectivePercent: number | null;
  remaining: number | null;
  waiting: number | null;
}

/** Every project of a run in the order it was given. */
export function storedProjects(db: Db, runId: string): StoredProject[] {
  return db
    .prepare(
      `SELECT id, project_path AS projectPath, family, slug, name, url, status, side,
              read_exports AS readExports, card_percent AS percent, effective_percent AS effectivePercent,
              remaining, waiting
         FROM pipeline_projects WHERE run_id = ? ORDER BY ordinal`,
    )
    .all(runId) as StoredProject[];
}

export const isResumable = (status: ProjectStatus): boolean => RESUMABLE.includes(status);

export function startProject(db: Db, projectId: number): void {
  db.prepare(`UPDATE pipeline_projects SET status = 'working', note = NULL WHERE id = ?`).run(projectId);
}

export function setProject(db: Db, projectId: number, status: ProjectStatus, note: string | null): void {
  db.prepare(`UPDATE pipeline_projects SET status = ?, note = ? WHERE id = ?`).run(
    status,
    note && note.length > 300 ? `${note.slice(0, 300)}…` : note,
    projectId,
  );
}

export function subStatuses(db: Db, projectId: number): { path: string; queueStatus: string | null; status: SubStatus }[] {
  return db
    .prepare(
      `SELECT project_path AS path, queue_status AS queueStatus, status
         FROM pipeline_subprojects WHERE project_id = ?`,
    )
    .all(projectId) as { path: string; queueStatus: string | null; status: SubStatus }[];
}

/** Sub-projects a resume must not import or send again (a lingering `sending` is as unknown as `unverified`). */
export function lockedSubPaths(db: Db, projectId: number): Set<string> {
  return new Set(
    subStatuses(db, projectId)
      .filter((s) => s.status === 'sent' || s.status === 'unverified' || s.status === 'sending')
      .map((s) => s.path),
  );
}

const PENDING_SUB: readonly SubStatus[] = ['queued', 'imported', 'translating', 'ready', 'failed'];

/** How a completion card ended, as the worker reports it. */
export type CardOutcome = 'completed' | 'skipped' | 'failed' | 'stopped' | 'halt';

/**
 * Settles a completion project after its card: sub-projects left in flight get a
 * final state, and the project's status follows from them. An unverified
 * sub-project is reported for the project once nothing else in it is pending.
 */
export function finishProject(db: Db, projectId: number, outcome: CardOutcome, note: string | null): ProjectStatus {
  const rest: SubStatus = outcome === 'stopped' ? 'queued' : outcome === 'skipped' ? 'skipped' : 'failed';
  db.prepare(`UPDATE pipeline_subprojects SET status = 'unverified' WHERE project_id = ? AND status = 'sending'`).run(projectId);
  db.prepare(
    `UPDATE pipeline_subprojects SET status = ?
      WHERE project_id = ? AND status IN ('imported','translating','ready'${outcome === 'skipped' ? ",'queued'" : ''})`,
  ).run(rest, projectId);

  const subs = subStatuses(db, projectId).map((s) => s.status);
  const unverified = subs.includes('unverified');
  const pending = subs.some((s) => PENDING_SUB.includes(s));
  const status: ProjectStatus =
    outcome === 'stopped'
      ? pending || !unverified ? 'queued' : 'unverified'
      : outcome === 'halt' || outcome === 'failed'
        ? pending || !unverified ? 'failed' : 'unverified'
        : subs.includes('failed')
          ? 'failed'
          : unverified
            ? 'unverified'
            : outcome === 'skipped' && !subs.includes('sent')
              ? 'skipped'
              : 'done';
  setProject(db, projectId, status, note);
  return status;
}

const subKey = `project_id = ? AND project_path = ? AND ifnull(queue_status, '') = ?`;
const keyOf = (ref: SubRef): [number, string, string] => [ref.projectId, ref.path, ref.queueStatus ?? ''];

export function ensureSub(db: Db, ref: SubRef, status: SubStatus = 'queued'): void {
  db.prepare(
    `INSERT INTO pipeline_subprojects (project_id, run_id, project_path, queue_status, status)
     SELECT id, run_id, ?, ?, ? FROM pipeline_projects WHERE id = ?
     ON CONFLICT DO NOTHING`,
  ).run(ref.path, ref.queueStatus ?? null, status, ref.projectId);
}

/** The project's counters and percentages, summed from its sub-project rows. */
const ROLLUP_SQL = `UPDATE pipeline_projects
        SET strings_total = s.total,
            percent_before = CASE WHEN s.total > 0 AND NOT s.queue THEN min(100.0, 100.0 * s.before / s.total) END,
            percent_after = CASE WHEN s.total > 0 AND NOT s.queue AND (percent_after IS NOT NULL OR s.sent > 0)
                                 THEN min(100.0, 100.0 * s.now / s.total) END,
            work_total = s.work_total, work_done = s.work_done, sent = s.sent, approved = s.approved,
            rejected = s.rejected, updated = s.updated, left_count = s.left_count, dropped = s.dropped
       FROM (SELECT sum(current_count + waiting_count + fuzzy_count + untranslated_count) AS total,
                    sum(ifnull(before_current, 0)) AS before, sum(current_count) AS now,
                    sum(work_total) AS work_total, sum(work_done) AS work_done, sum(sent) AS sent,
                    sum(approved) AS approved, sum(rejected) AS rejected, sum(updated) AS updated,
                    sum(left_count) AS left_count, sum(dropped) AS dropped, count(queue_status) > 0 AS queue
               FROM pipeline_subprojects WHERE project_id = ?
             HAVING count(*) > 0) AS s
      WHERE id = ?`;

export function rollup(db: Db, projectId: number): void {
  db.prepare(ROLLUP_SQL).run(projectId, projectId);
}

/**
 * What a scan found pending, one row per queue. A scan can hold thousands of
 * projects, so the statements are prepared once and each project is summed once.
 */
export function recordQueueTargets(
  db: Db,
  projects: readonly {
    projectId: number;
    queues: readonly { path: string; queueStatus: 'waiting' | 'fuzzy'; count: number }[];
  }[],
): void {
  const ensure = db.prepare(
    `INSERT INTO pipeline_subprojects (project_id, run_id, project_path, queue_status, status)
     SELECT id, run_id, ?, ?, 'queued' FROM pipeline_projects WHERE id = ?
     ON CONFLICT DO NOTHING`,
  );
  // Rows acted on have left the queue; what is still listed includes the ones left in it.
  const update = db.prepare(
    `UPDATE pipeline_subprojects
        SET current_count = 0, waiting_count = @waiting, fuzzy_count = @fuzzy, untranslated_count = 0,
            before_current = CASE WHEN sent = 0 THEN 0 ELSE before_current END,
            work_total = max(work_done, approved + rejected + updated + @waiting + @fuzzy)
      WHERE project_id = @projectId AND project_path = @path AND ifnull(queue_status, '') = @queueStatus`,
  );
  const sum = db.prepare(ROLLUP_SQL);
  db.transaction(() => {
    for (const { projectId, queues } of projects) {
      for (const { path, queueStatus, count } of queues) {
        ensure.run(path, queueStatus, projectId);
        update.run({
          projectId, path, queueStatus,
          waiting: queueStatus === 'waiting' ? count : 0,
          fuzzy: queueStatus === 'fuzzy' ? count : 0,
        });
      }
      sum.run(projectId, projectId);
    }
  })();
}

/** What a sub-project's strings are right now (creating its row when needed). */
export function setSubCounts(db: Db, ref: SubRef, counts: SubCounts): void {
  ensureSub(db, ref);
  const total = counts.current + counts.waiting + counts.fuzzy + counts.untranslated;
  db.prepare(
    `UPDATE pipeline_subprojects
        SET current_count = ?, waiting_count = ?, fuzzy_count = ?, untranslated_count = ?,
            before_current = CASE WHEN sent = 0 THEN ? ELSE before_current END
      WHERE ${subKey}`,
  ).run(counts.current, counts.waiting, counts.fuzzy, counts.untranslated, total > 0 ? counts.current : null, ...keyOf(ref));
  rollup(db, ref.projectId);
}

/** Set values (absent ones are kept). */
export function setSub(
  db: Db,
  ref: SubRef,
  patch: { status?: SubStatus; workTotal?: number; workDone?: number; left?: number; dropped?: number },
): void {
  ensureSub(db, ref);
  db.prepare(
    `UPDATE pipeline_subprojects
        SET status = ifnull(?, status), work_total = ifnull(?, work_total), work_done = ifnull(?, work_done),
            left_count = ifnull(?, left_count), dropped = ifnull(?, dropped)
      WHERE ${subKey}`,
  ).run(
    patch.status ?? null, patch.workTotal ?? null, patch.workDone ?? null, patch.left ?? null, patch.dropped ?? null,
    ...keyOf(ref),
  );
  rollup(db, ref.projectId);
}

/** Add to a queue row's counters; its total never falls below what was processed. */
export function addSubCounters(db: Db, ref: SubRef, delta: Partial<Omit<Counters, 'workTotal'>>): void {
  db.prepare(
    `UPDATE pipeline_subprojects
        SET work_done = work_done + @workDone, work_total = max(work_total, work_done + @workDone),
            sent = sent + @sent, approved = approved + @approved, rejected = rejected + @rejected,
            updated = updated + @updated, left_count = left_count + @left, dropped = dropped + @dropped
      WHERE project_id = @projectId AND project_path = @path AND ifnull(queue_status, '') = @queueStatus`,
  ).run({
    workDone: 0, sent: 0, approved: 0, rejected: 0, updated: 0, left: 0, dropped: 0,
    ...delta,
    projectId: ref.projectId, path: ref.path, queueStatus: ref.queueStatus ?? '',
  });
  rollup(db, ref.projectId);
}

/**
 * Written synchronously as the upload leaves, before it can be applied. Throws
 * when it cannot be recorded: an unrecorded upload must not be sent.
 */
export function markUploadSending(db: Db, ref: SubRef): void {
  ensureSub(db, ref);
  const changed = db.prepare(`UPDATE pipeline_subprojects SET status = 'sending' WHERE ${subKey}`).run(...keyOf(ref)).changes;
  if (changed !== 1) throw new Error('Gönderim durumu kaydedilemedi; hiçbir şey gönderilmedi.');
}

/** Strings translate.wordpress.org confirmed, counted locally (the site's tables lag behind). */
export function recordSent(db: Db, ref: SubRef, sent: { untranslated: number; waiting: number; fuzzy: number }): void {
  const total = sent.untranslated + sent.waiting + sent.fuzzy;
  if (total === 0) return;
  db.prepare(
    `UPDATE pipeline_subprojects
        SET sent = sent + ?, current_count = current_count + ?,
            untranslated_count = max(0, untranslated_count - ?),
            waiting_count = max(0, waiting_count - ?), fuzzy_count = max(0, fuzzy_count - ?)
      WHERE ${subKey}`,
  ).run(total, total, sent.untranslated, sent.waiting, sent.fuzzy, ...keyOf(ref));
  rollup(db, ref.projectId);
}

/** A queue write is leaving: until its outcome is known, its row is never sent again. */
export function markRowSending(db: Db, runId: string, ref: SubRef, translationId: number): void {
  db.prepare(`INSERT OR IGNORE INTO pipeline_unknown (run_id, translation_id) VALUES (?, ?)`).run(runId, translationId);
  setSub(db, ref, { status: 'sending' });
}

/** `status` is what the row goes back to: `unverified` once any of its writes is unknown. */
export function markRowKnown(
  db: Db,
  runId: string,
  ref: SubRef,
  translationId: number,
  status: 'translating' | 'unverified',
): void {
  db.prepare(`DELETE FROM pipeline_unknown WHERE run_id = ? AND translation_id = ?`).run(runId, translationId);
  setSub(db, ref, { status });
}

export function unknownRows(db: Db, runId: string): number[] {
  return (db.prepare(`SELECT translation_id AS id FROM pipeline_unknown WHERE run_id = ?`).all(runId) as { id: number }[]).map(
    (row) => row.id,
  );
}

/** What was in flight goes back to waiting; an unrecorded upload outcome stays unknown. */
function settleRun(db: Db, runId: string, kind: PipelineKind): void {
  db.prepare(`UPDATE pipeline_subprojects SET status = 'unverified' WHERE run_id = ? AND status = 'sending'`).run(runId);
  db.prepare(
    `UPDATE pipeline_subprojects SET status = 'queued' WHERE run_id = ? AND status IN ('imported','translating','ready')`,
  ).run(runId);
  // A completion project with nothing left but sub-projects that are never sent
  // again is not resumable. An unverified queue may still hold unseen rows.
  db.prepare(
    `UPDATE pipeline_projects
        SET status = CASE
              WHEN ? = 'completion'
               AND EXISTS (SELECT 1 FROM pipeline_subprojects s
                            WHERE s.project_id = pipeline_projects.id AND s.status = 'unverified')
               AND NOT EXISTS (SELECT 1 FROM pipeline_subprojects s
                                WHERE s.project_id = pipeline_projects.id
                                  AND s.status IN (${PENDING_SUB.map((s) => `'${s}'`).join(',')}))
              THEN 'unverified' ELSE 'queued' END
      WHERE run_id = ? AND rank = 0`,
  ).run(kind, runId);
}

export function finishRun(db: Db, runId: string, status: RunStatus, error: string | null): void {
  db.transaction(() => {
    const run = db.prepare(`SELECT kind FROM pipeline_runs WHERE id = ?`).get(runId) as { kind: PipelineKind } | undefined;
    if (!run) return;
    settleRun(db, runId, run.kind);
    db.prepare(
      `UPDATE pipeline_runs SET status = ?, error = ?, finished_at = datetime('now'), updated_at = datetime('now')
        WHERE id = ?`,
    ).run(status, error, runId);
  })();
}

/** At server start: a run still marked `running` belonged to a process that is gone. */
export function resetInterruptedRun(db: Db, kind: PipelineKind): boolean {
  const run = getRun(db, kind);
  if (run?.status !== 'running') return false;
  finishRun(db, run.id, 'stopped', INTERRUPTED_NOTE);
  touch(db, run.id);
  return true;
}

export const PIPELINE_COUNTS_SQL = `SELECT rank, count(*) AS n FROM pipeline_projects WHERE run_id = ? GROUP BY rank`;

const projectColumns = `id, project_path AS projectPath, family, slug, name, url, status, note,
  strings_total AS stringsTotal, percent_before AS percentBefore, percent_after AS percentAfter,
  card_percent AS cardPercent, work_total AS workTotal, work_done AS workDone, sent, approved, rejected,
  updated, left_count AS "left", dropped`;

export const PIPELINE_PAGE_SQL = `SELECT ${projectColumns} FROM pipeline_projects
  WHERE run_id = ? ORDER BY rank, ordinal LIMIT ? OFFSET ?`;

export const PIPELINE_STATUS_PAGE_SQL = `SELECT ${projectColumns} FROM pipeline_projects
  WHERE run_id = ? AND rank = ? ORDER BY ordinal LIMIT ? OFFSET ?`;

export const pipelineSubsSql = (count: number): string => `SELECT project_id AS projectId, project_path AS projectPath,
  queue_status AS queueStatus, status, current_count AS current, waiting_count AS waiting, fuzzy_count AS fuzzy,
  untranslated_count AS untranslated, work_total AS workTotal, work_done AS workDone, sent, approved, rejected,
  updated, left_count AS "left", dropped
  FROM pipeline_subprojects WHERE project_id IN (${Array.from({ length: count }, () => '?').join(', ')})`;

/** The latest run of a kind with one page of its projects. */
export function readPipeline(
  db: Db,
  kind: PipelineKind,
  query: { status?: ProjectStatus | undefined; limit: number; offset: number },
): PipelineView {
  const run = getRun(db, kind);
  if (!run) return { run: null, total: 0, projects: [] };

  const counts = Object.fromEntries(PROJECT_STATUSES.map((s) => [s, 0])) as Record<ProjectStatus, number>;
  for (const row of db.prepare(PIPELINE_COUNTS_SQL).all(run.id) as { rank: number; n: number }[]) {
    counts[PROJECT_STATUSES[row.rank]!] = row.n;
  }
  const resumableCount = RESUMABLE.reduce((total, s) => total + counts[s], 0);

  type Row = Omit<PipelineProject, 'percent' | 'subProjects'> & { cardPercent: number | null };
  const rows = (
    query.status
      ? db.prepare(PIPELINE_STATUS_PAGE_SQL).all(run.id, PROJECT_STATUSES.indexOf(query.status), query.limit, query.offset)
      : db.prepare(PIPELINE_PAGE_SQL).all(run.id, query.limit, query.offset)
  ) as Row[];

  const subs = new Map<number, PipelineSubProject[]>();
  if (rows.length > 0) {
    const found = db.prepare(pipelineSubsSql(rows.length)).all(...rows.map((r) => r.id)) as (PipelineSubProject & {
      projectId: number;
    })[];
    for (const { projectId, ...sub } of found) subs.set(projectId, [...(subs.get(projectId) ?? []), sub]);
  }

  const projects = rows.map(({ cardPercent, ...row }) => ({
    ...row,
    // Completion: how much of the project is translated. Queue: how far its rows got.
    percent:
      kind === 'completion'
        ? Math.min(100, Math.max(0, row.percentAfter ?? row.percentBefore ?? cardPercent ?? 0))
        : row.status === 'done'
          ? 100
          : (clampPercent(row.workDone, row.workTotal) ?? 0),
    subProjects: subs.get(row.id) ?? [],
  }));

  return {
    run: { ...run, resumable: run.status !== 'running' && resumableCount > 0, resumableCount, counts },
    total: query.status ? counts[query.status] : Object.values(counts).reduce((a, b) => a + b, 0),
    projects,
  };
}

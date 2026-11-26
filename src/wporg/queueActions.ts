import type { Db } from '../db/open.ts';

/** One decided queue row, as stored in `queue_actions`. */
export interface QueueActionInput {
  runId: string;
  mode: 'dry_run' | 'apply';
  projectPath: string;
  slug: string;
  translationId: number;
  source: string;
  translation: string;
  /** The same strings the worker logs: approved, rejected, candidate_approve, … */
  action: string;
  verdict?: string | undefined;
  basis?: string | undefined;
  engine?: string | undefined;
  model?: string | undefined;
  reason?: string | undefined;
  expected?: string | undefined;
  proposal?: string | undefined;
  httpError?: string | undefined;
}

export interface QueueActionRow {
  id: number;
  createdAt: string;
  runId: string;
  mode: string;
  projectPath: string;
  slug: string;
  translationId: number;
  source: string;
  translation: string;
  action: string;
  verdict: string | null;
  basis: string | null;
  engine: string | null;
  model: string | null;
  reason: string | null;
  expected: string | null;
  proposal: string | null;
  httpError: string | null;
}

export interface QueueActionFilter {
  runId?: string | undefined;
  action?: string | undefined;
  /** Inclusive lower bound on `created_at` (UTC, `YYYY-MM-DD HH:MM:SS`). */
  createdFrom?: string | undefined;
  /** Exclusive upper bound on `created_at` (UTC, `YYYY-MM-DD HH:MM:SS`). */
  createdTo?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export const MAX_ACTIONS_PAGE = 500;

/** A caught error as text. `JSON.stringify(new Error('x'))` is `{}`. */
export const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/**
 * The UTC `created_at` boundary for a local calendar day (`YYYY-MM-DD`), or null
 * when the text is not a real date. `addDays = 1` gives the day's end (exclusive).
 * `created_at` is stored in UTC while the owner thinks in local days.
 */
export function utcFromLocalDay(day: string, addDays = 0): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [year, month, date] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const day0 = new Date(year, month - 1, date, 0, 0, 0, 0);
  if (day0.getFullYear() !== year || day0.getMonth() !== month - 1 || day0.getDate() !== date) return null;
  const local = new Date(year, month - 1, date + addDays, 0, 0, 0, 0);
  return local.toISOString().slice(0, 19).replace('T', ' ');
}

export function recordQueueAction(db: Db, entry: QueueActionInput): void {
  db.prepare(
    `INSERT INTO queue_actions
       (run_id, mode, project_path, slug, translation_id, source, translation, action,
        verdict, basis, engine, model, reason, expected, proposal, http_error)
     VALUES (@runId, @mode, @projectPath, @slug, @translationId, @source, @translation, @action,
             @verdict, @basis, @engine, @model, @reason, @expected, @proposal, @httpError)`,
  ).run({
    runId: entry.runId,
    mode: entry.mode,
    projectPath: entry.projectPath,
    slug: entry.slug,
    translationId: entry.translationId,
    source: entry.source,
    translation: entry.translation,
    action: entry.action,
    verdict: entry.verdict ?? null,
    basis: entry.basis ?? null,
    engine: entry.engine ?? null,
    model: entry.model ?? null,
    reason: entry.reason ?? null,
    expected: entry.expected ?? null,
    proposal: entry.proposal ?? null,
    httpError: entry.httpError ?? null,
  });
}

/** The WHERE clause and its parameters; the plan test runs these same statements. */
export function actionsWhere(filter: QueueActionFilter): { sql: string; params: string[] } {
  const clauses: string[] = [];
  const params: string[] = [];
  if (filter.runId) {
    clauses.push('run_id = ?');
    params.push(filter.runId);
  }
  if (filter.action) {
    clauses.push('action = ?');
    params.push(filter.action);
  }
  if (filter.createdFrom) {
    clauses.push('created_at >= ?');
    params.push(filter.createdFrom);
  }
  if (filter.createdTo) {
    clauses.push('created_at < ?');
    params.push(filter.createdTo);
  }
  return { sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '', params };
}

/**
 * Newest first. The id window is chosen on its own (an index or the primary key,
 * stopping after limit + offset rows), then exactly those rows are fetched by
 * primary key. CROSS JOIN pins that order: left to itself the planner drives from
 * the big table and scans it. Re-sorting the window is bounded by the page cap.
 */
export function actionsPageSql(where: string): string {
  // A date window is walked through idx_queue_actions_created_at, newest first
  // (created_at is monotone with id), so it stops after limit + offset rows
  // instead of walking the primary key and filtering.
  const dated = where.includes('created_at');
  const window = dated
    ? `SELECT id FROM queue_actions INDEXED BY idx_queue_actions_created_at ${where} ORDER BY created_at DESC, id DESC`
    : `SELECT id FROM queue_actions ${where} ORDER BY id DESC`;
  return `WITH page AS (
            ${window} LIMIT ? OFFSET ?
          )
          SELECT a.id, a.created_at AS createdAt, a.run_id AS runId, a.mode,
                 a.project_path AS projectPath, a.slug, a.translation_id AS translationId,
                 a.source, a.translation, a.action, a.verdict, a.basis, a.engine, a.model,
                 a.reason, a.expected, a.proposal, a.http_error AS httpError
            FROM page CROSS JOIN queue_actions a ON a.id = page.id
           ORDER BY a.id DESC`;
}

export function listQueueActions(
  db: Db,
  filter: QueueActionFilter = {},
): { total: number; rows: QueueActionRow[] } {
  const { sql, params } = actionsWhere(filter);
  const limit = Math.min(Math.max(1, filter.limit ?? 100), MAX_ACTIONS_PAGE);
  const offset = Math.max(0, filter.offset ?? 0);

  const total = (
    db.prepare(`SELECT count(*) AS n FROM queue_actions ${sql}`).get(...params) as { n: number }
  ).n;
  const rows = db.prepare(actionsPageSql(sql)).all(...params, limit, offset) as QueueActionRow[];
  return { total, rows };
}

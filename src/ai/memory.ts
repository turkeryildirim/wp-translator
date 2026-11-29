import { createHash } from 'node:crypto';
import type { Db } from '../db/open.ts';
import { affixes } from '../text/whitespace.ts';

export { affixes, reapply, type Affixes } from '../text/whitespace.ts';

export type Kind = 'translation' | 'judgement';

/** Separates fields so two different questions cannot hash alike. */
const SEPARATOR = '\u001f';

const digest = (parts: readonly string[]): string =>
  createHash('sha256').update(parts.join(SEPARATOR)).digest('hex');

/**
 * The key for one question, over the cores rather than the exact bytes.
 *
 * Everything that distinguishes meaning is kept; only the surrounding
 * whitespace is factored out, and that is restored from the string being
 * answered rather than from the one that was asked about.
 */
export const questionKey = (parts: readonly string[]): string =>
  digest(parts.map((part) => affixes(part).core));

/** The rules an answer was given under. Changing them retires the answers. */
export const rulesKey = (styleGuide: string): string => digest([styleGuide]);

export interface Remembered<T> {
  answer: T;
  model: string | null;
  /** The CLI tool that gave the answer; null for rows stored before it was recorded. */
  engine: string | null;
}

/** What the model said last time, or null if it was never asked this. */
export function recall<T>(
  db: Db,
  kind: Kind,
  keyHash: string,
  rulesHash: string,
): Remembered<T> | null {
  const row = db
    .prepare(
      `SELECT id, answer, model, engine FROM ai_memory
        WHERE kind = ? AND key_hash = ? AND rules_hash = ?`,
    )
    .get(kind, keyHash, rulesHash) as
    | { id: number; answer: string; model: string | null; engine: string | null }
    | undefined;
  if (!row) return null;

  db.prepare(`UPDATE ai_memory SET uses = uses + 1, used_at = datetime('now') WHERE id = ?`).run(
    row.id,
  );

  try {
    return { answer: JSON.parse(row.answer) as T, model: row.model, engine: row.engine };
  } catch {
    // A row we cannot read is worse than none: drop it rather than fail the run.
    db.prepare(`DELETE FROM ai_memory WHERE id = ?`).run(row.id);
    return null;
  }
}

export interface StoredAnswer<T> {
  id: number;
  answer: T;
  model: string | null;
  engine: string | null;
}

/**
 * Every answer stored for one question under ANY rules hash (another model,
 * another project's terms, an older style guide). For callers that only compare
 * a stored answer with a given text and never serve it as a fresh model answer.
 * Served by the prefix (kind, key_hash) of idx_ai_memory_key. Counts no use; the
 * caller calls `markUsed` for the row it relied on. Unreadable rows are skipped.
 */
export function recallAnyRules<T>(db: Db, kind: Kind, keyHash: string): StoredAnswer<T>[] {
  const rows = db
    .prepare(`SELECT id, answer, model, engine FROM ai_memory WHERE kind = ? AND key_hash = ?`)
    .all(kind, keyHash) as Array<{ id: number; answer: string; model: string | null; engine: string | null }>;
  const out: StoredAnswer<T>[] = [];
  for (const row of rows) {
    try {
      out.push({ id: row.id, answer: JSON.parse(row.answer) as T, model: row.model, engine: row.engine });
    } catch {
      // skipped
    }
  }
  return out;
}

export interface VariantRow<T> {
  id: number;
  answer: T;
  /** The source the row was stored for, so its edge punctuation can be compared with the asking unit's. */
  sourceText: string;
}

/**
 * Every answer stored under a variant key. Nothing is counted as a use here:
 * the caller decides whether the rows agree and then calls `markUsed`.
 * Served by idx_ai_memory_variant. A row that cannot be read is skipped.
 */
export function recallVariant<T>(
  db: Db,
  kind: Kind,
  variantHash: string,
  rulesHash: string,
): VariantRow<T>[] {
  const rows = db
    .prepare(
      `SELECT id, answer, source_text AS sourceText FROM ai_memory
        WHERE kind = ? AND variant_hash = ? AND rules_hash = ?`,
    )
    .all(kind, variantHash, rulesHash) as Array<{ id: number; answer: string; sourceText: string }>;
  const out: VariantRow<T>[] = [];
  for (const row of rows) {
    try {
      out.push({ id: row.id, answer: JSON.parse(row.answer) as T, sourceText: row.sourceText });
    } catch {
      // An unreadable row means no agreement can be trusted.
      return [];
    }
  }
  return out;
}

/** Count a row as used, as an exact hit does. */
export function markUsed(db: Db, id: number): void {
  db.prepare(`UPDATE ai_memory SET uses = uses + 1, used_at = datetime('now') WHERE id = ?`).run(id);
}

export interface Remember {
  kind: Kind;
  keyHash: string;
  rulesHash: string;
  sourceText: string;
  question: unknown;
  answer: unknown;
  model?: string | null;
  /** The CLI tool that gave the answer (agy, codex, claude, opencode). */
  engine?: string | null;
  /** Opaque edge-and-case-insensitive key for the variant fallback; omit where there is none. */
  variantHash?: string | null;
}

/** Keep an answer for next time. A repeat replaces what was there. */
export function remember(db: Db, entry: Remember): void {
  db.prepare(
    `INSERT INTO ai_memory (kind, key_hash, rules_hash, source_text, question, answer, model, engine, variant_hash)
     VALUES (@kind, @keyHash, @rulesHash, @sourceText, @question, @answer, @model, @engine, @variantHash)
     ON CONFLICT (kind, key_hash, rules_hash) DO UPDATE SET
       answer = excluded.answer, model = excluded.model, engine = excluded.engine,
       variant_hash = excluded.variant_hash, created_at = datetime('now')`,
  ).run({
    kind: entry.kind,
    keyHash: entry.keyHash,
    rulesHash: entry.rulesHash,
    sourceText: entry.sourceText,
    question: JSON.stringify(entry.question),
    answer: JSON.stringify(entry.answer),
    model: entry.model ?? null,
    engine: entry.engine ?? null,
    variantHash: entry.variantHash ?? null,
  });
}

export interface MemoryCounts {
  translation: number;
  judgement: number;
  /** How many answers have been served from memory rather than bought again. */
  reuses: number;
}

export function memoryCounts(db: Db): MemoryCounts {
  const row = db
    .prepare(
      `SELECT sum(kind = 'translation') AS translation,
              sum(kind = 'judgement') AS judgement,
              ifnull(sum(uses), 0) AS reuses
         FROM ai_memory`,
    )
    .get() as Record<string, number | null>;

  return {
    translation: row.translation ?? 0,
    judgement: row.judgement ?? 0,
    reuses: row.reuses ?? 0,
  };
}

export interface MemoryRow {
  id: number;
  kind: Kind;
  keyHash: string;
  sourceText: string;
  answer: unknown;
  model: string | null;
  /** The CLI tool; null for rows stored before it was recorded. */
  engine: string | null;
  uses: number;
  usedAt: string | null;
  createdAt: string;
}

export interface MemoryListResult {
  total: number;
  entries: MemoryRow[];
}

export type SearchScope = 'source' | 'answer' | 'both';

/** The verdicts a stored judgement can carry. */
export const MEMORY_VERDICTS = ['agreed', 'flagged', 'unknown'] as const;
export type MemoryVerdict = (typeof MEMORY_VERDICTS)[number];

/** In the engine and model filters: rows whose value is NULL (stored before it was recorded). */
export const MEMORY_NONE = '__none__';

export interface MemoryFilter {
  kind?: Kind | undefined;
  search?: string | undefined;
  /** Where to look; both by default. */
  scope?: SearchScope | undefined;
  /** Byte-exact when true; otherwise `fold` on the source and `fold_tr` on the answer. */
  caseSensitive?: boolean | undefined;
  /** The CLI tool, or `MEMORY_NONE` for rows without one. */
  engine?: string | undefined;
  /** The model, or `MEMORY_NONE` for rows without one. */
  model?: string | undefined;
  /** Inclusive day, `YYYY-MM-DD` (UTC, as stored) on `created_at`. Anything else is ignored. */
  dateFrom?: string | undefined;
  /** Inclusive day, `YYYY-MM-DD`. */
  dateTo?: string | undefined;
  /** Only judgements carrying this verdict (`$.verdict` of the stored answer). */
  verdict?: MemoryVerdict | undefined;
}

/** The WHERE clause shared by the listing, its count and the delete of a whole filter. */
export function memoryWhere(filter: MemoryFilter): { sql: string; params: unknown[] } {
  const search = filter.search?.trim();
  const scope = filter.scope ?? 'both';
  const caseSensitive = filter.caseSensitive === true;

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (filter.kind) {
    whereClauses.push('kind = ?');
    params.push(filter.kind);
  }

  if (filter.verdict) {
    // The verdict lives in the JSON answer; a row that is not valid JSON never matches.
    whereClauses.push(
      "kind = 'judgement' AND CASE WHEN json_valid(answer) THEN json_extract(answer, '$.verdict') END = ?",
    );
    params.push(filter.verdict);
  }

  for (const [column, value] of [['engine', filter.engine], ['model', filter.model]] as const) {
    if (value === undefined || value === '') continue;
    if (value === MEMORY_NONE) {
      whereClauses.push(`${column} IS NULL`);
    } else {
      whereClauses.push(`${column} = ?`);
      params.push(value);
    }
  }

  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (filter.dateFrom && day.test(filter.dateFrom)) {
    whereClauses.push('created_at >= ?');
    params.push(`${filter.dateFrom} 00:00:00`);
  }
  if (filter.dateTo && day.test(filter.dateTo)) {
    // Through the end of that day: strictly before the next one.
    whereClauses.push("created_at < datetime(?, '+1 day')");
    params.push(`${filter.dateTo} 00:00:00`);
  }

  if (search) {
    // The answer column holds JSON, so the needle is escaped the same way.
    const answerNeedle = JSON.stringify(search).slice(1, -1);
    // Case-insensitive search is folded in the application (SQLite folds ASCII
    // only): English source with `fold`, Turkish answer with `fold_tr`, where
    // `İ` pairs with `i` and `I` with `ı`. Case-sensitive is byte-exact.
    const inSource = caseSensitive ? 'instr(source_text, ?) > 0' : 'instr(fold(source_text), fold(?)) > 0';
    const inAnswer = caseSensitive ? 'instr(answer, ?) > 0' : 'instr(fold_tr(answer), fold_tr(?)) > 0';
    if (scope === 'source') {
      whereClauses.push(inSource);
      params.push(search);
    } else if (scope === 'answer') {
      whereClauses.push(inAnswer);
      params.push(answerNeedle);
    } else {
      whereClauses.push(`(${inSource} OR ${inAnswer})`);
      params.push(search, answerNeedle);
    }
  }

  return { sql: whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '', params };
}

export interface MemoryFacets {
  /** Every tool present in the table; null stands for rows stored before it was recorded. */
  engines: Array<string | null>;
  /** Every model present; null for rows without one. */
  models: Array<string | null>;
}

export function memoryFacets(db: Db): MemoryFacets {
  const distinct = (column: 'engine' | 'model'): Array<string | null> =>
    (db.prepare(`SELECT DISTINCT ${column} AS v FROM ai_memory ORDER BY v`).all() as Array<{ v: string | null }>).map(
      (r) => r.v,
    );
  return { engines: distinct('engine'), models: distinct('model') };
}

export function listMemoryEntries(
  db: Db,
  options?: MemoryFilter & { limit?: number | undefined; offset?: number | undefined },
): MemoryListResult {
  const limit = options?.limit ?? 50;
  const offset = options?.offset ?? 0;
  const { sql: whereSql, params } = memoryWhere(options ?? {});

  const totalRow = db.prepare(`SELECT count(*) AS cnt FROM ai_memory ${whereSql}`).get(...params) as { cnt: number };
  const total = totalRow?.cnt ?? 0;

  // The page of ids is cut first (newest first, stopping at LIMIT), and only then
  // are the wide columns read, so a search does not drag every answer through a join.
  const rows = db.prepare(`
    WITH page AS (
      SELECT id FROM ai_memory ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?
    )
    SELECT m.id, m.kind, m.key_hash AS keyHash, m.source_text AS sourceText, m.answer, m.model,
           m.engine, m.uses, m.used_at AS usedAt, m.created_at AS createdAt
      FROM page JOIN ai_memory m ON m.id = page.id
     ORDER BY m.id DESC
  `).all(...params, limit, offset) as Array<{
    id: number;
    kind: Kind;
    keyHash: string;
    sourceText: string;
    answer: string;
    model: string | null;
    engine: string | null;
    uses: number;
    usedAt: string | null;
    createdAt: string;
  }>;

  const entries: MemoryRow[] = rows.map((r) => {
    let parsed: unknown = r.answer;
    try {
      parsed = JSON.parse(r.answer);
    } catch {}
    return {
      id: r.id,
      kind: r.kind,
      keyHash: r.keyHash,
      sourceText: r.sourceText,
      answer: parsed,
      model: r.model,
      engine: r.engine,
      uses: r.uses,
      usedAt: r.usedAt,
      createdAt: r.createdAt,
    };
  });

  return { total, entries };
}

export function deleteMemoryEntry(db: Db, id: number): boolean {
  const info = db.prepare('DELETE FROM ai_memory WHERE id = ?').run(id);
  return info.changes > 0;
}

export function deleteMemoryEntries(db: Db, ids: number[]): number {
  let deleted = 0;
  // In slices, so SQLite's limit on host parameters cannot be hit.
  db.transaction(() => {
    for (let at = 0; at < ids.length; at += 900) {
      const slice = ids.slice(at, at + 900);
      const placeholders = slice.map(() => '?').join(',');
      deleted += db.prepare(`DELETE FROM ai_memory WHERE id IN (${placeholders})`).run(...slice).changes;
    }
  })();
  return deleted;
}

/** Delete every row the filter matches (the whole table for an empty filter). */
export function clearMemory(db: Db, filter: MemoryFilter = {}): number {
  const { sql, params } = memoryWhere(filter);
  return db.prepare(`DELETE FROM ai_memory ${sql}`).run(...params).changes;
}


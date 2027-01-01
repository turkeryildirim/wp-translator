import type { Db } from '../db/open.ts';
import { defaultTagId } from './sources.ts';
import { inferPos } from './glossary.ts';
import { affixes, reapply } from '../text/whitespace.ts';
import { carryVariant, sentenceStart, variantText } from '../glossary/key.ts';
import { KEEP_TERM_SQL, storedTerm, termSource } from '../glossary/termCase.ts';
import type { Term } from '../glossary/terminology.ts';
import { checkTranslation, checkWarnings, QUALITY_RULES_VERSION, type CheckFailure } from '../quality/check.ts';
import { getAppSetting, setAppSetting } from '../db/appSettings.ts';
import { logMessage } from '../db/logs.ts';
import { badRequest, notFound } from './errors.ts';
import { createReplacer } from './multiReplace.ts';

export type UnitState = 'untranslated' | 'review' | 'ok';
export type Provenance = 'glossary' | 'ai' | 'human';

export interface UnitRow {
  id: number;
  msgid: string;
  msgidPlural: string | null;
  msgctxt: string | null;
  msgstr: string | null;
  msgstrPlural: string | null;
  state: UnitState;
  provenance: Provenance | null;
  /** Which store filled the unit, when `provenance` is `glossary` and the entry still exists. */
  filledFrom?: 'sozluk' | 'termbank' | null;
  /** A waiting or fuzzy submission from translate.wordpress.org the owner has not yet touched. */
  suggestion: 'waiting' | 'fuzzy' | null;
  /** Quality-check failures. Approval is blocked while this is non-empty. */
  failures: CheckFailure[];
  /**
   * Non-blocking observations (`checkWarnings`). Never read by `blocked`,
   * approval, export or bulk approve; shown to the owner as information only.
   */
  warnings: CheckFailure[];
  /** Other translations the glossary holds for this string, best first. */
  candidates: Candidate[];
  /** True when the string carries placeholders, HTML, plurals, or is long. */
  structured: boolean;
}

export interface Candidate {
  translation: string;
  tag: string;
}

/**
 * What the queue is showing. Named for what the owner is looking for rather than
 * for the column it reads: `blocked` and `upstream` are not states.
 */
export type QueueView =
  | 'all'
  | 'untranslated'
  | 'waiting'
  | 'fuzzy'
  | 'translated'
  | 'blocked'
  | 'upstream';

export interface UnitFilter {
  view?: QueueView;
  search?: string;
  /** Match the query's casing exactly. Off by default. */
  caseSensitive?: boolean;
  /** Which column to search. Both, unless narrowed. */
  scope?: 'source' | 'translation';
  limit?: number;
  offset?: number;
}

export interface UnitPage {
  rows: UnitRow[];
  /** Units matching the filter, not just the ones on this page. */
  total: number;
  /** How many the filter would show for each view, for the buttons. */
  counts: Record<QueueView, number>;
}

export interface ProjectSummary {
  id: number;
  name: string | null;
  projectPath: string;
  subProject: string | null;
  /** The project's page on translate.wordpress.org, as the owner gave it. */
  translateUrl: string;
  total: number;
  ok: number;
  review: number;
  untranslated: number;
}

const STRUCTURE = /%(?:\d+\$)?(?:ll|l|z|h)?[@sdifuxXgGc]|%%|<\/?[a-zA-Z][^<>]*>|\{[a-zA-Z_][\w.]*\}/;

export function listProjects(db: Db): ProjectSummary[] {
  return db
    .prepare(
      `SELECT p.id, p.name, p.project_path AS projectPath, p.sub_project AS subProject, p.translate_url AS translateUrl,
              count(u.id) AS total,
              sum(u.state = 'ok') AS ok,
              sum(u.state = 'review') AS review,
              sum(u.state = 'untranslated') AS untranslated
         FROM projects p LEFT JOIN translation_units u ON u.project_id = p.id
        GROUP BY p.id
        ORDER BY p.name, p.project_path`,
    )
    .all() as ProjectSummary[];
}

/**
 * A substring test over the source and/or the translation.
 *
 * Case-insensitive search folds each column with the function of its language:
 * `fold` for the English source (I, İ, ı, i all meet) and `fold_tr` for the
 * Turkish translation (İ→i, I→ı), and folds the needle with the same function as
 * the column it is compared to. Case-sensitive search is `instr`, a byte
 * comparison. Both read one project's rows, found through `idx_unit_*`.
 */
export function searchClause(
  search: string,
  scope: 'source' | 'translation' | undefined,
  sensitive: boolean | undefined,
): { sql: string; params: string[] } {
  const parts: string[] = [];
  if (scope !== 'translation') {
    parts.push(sensitive ? `instr(u.msgid, ?) > 0` : `instr(fold(u.msgid), fold(?)) > 0`);
  }
  if (scope !== 'source') {
    parts.push(
      sensitive
        ? `instr(ifnull(u.msgstr, ''), ?) > 0`
        : `instr(fold_tr(ifnull(u.msgstr, '')), fold_tr(?)) > 0`,
    );
  }
  return { sql: `(${parts.join(' OR ')})`, params: parts.map(() => search) };
}

/** The `WHERE` each view stands for, over `translation_units u`. */
const VIEW: Record<QueueView, string> = {
  all: '1 = 1',
  untranslated: `u.state = 'untranslated'`,
  // Awaiting the owner, minus the fuzzy submissions, which have their own tab.
  waiting: `u.state = 'review' AND (u.suggestion IS NULL OR u.suggestion <> 'fuzzy')`,
  fuzzy: `u.suggestion = 'fuzzy' AND u.state = 'review'`,
  translated: `u.state = 'ok'`,
  blocked: 'u.blocked = 1',
  // Translated by the service before the owner opened the project.
  upstream: `u.upstream = 'current' AND u.provenance IS NULL`,
};

/**
 * One page of the review queue, in catalogue order.
 *
 * Filtering and paging happen in SQL and only the page's rows are enriched, so
 * the cost does not grow with the project. The views replace sorting by
 * urgency: a filter says "show me the blocked ones" more directly.
 */
export function listUnits(db: Db, projectId: number, filter: UnitFilter = {}): UnitPage {
  const where: string[] = ['u.project_id = ?', VIEW[filter.view ?? 'all']];
  const params: unknown[] = [projectId];

  if (filter.search) {
    const search = searchClause(filter.search, filter.scope, filter.caseSensitive);
    where.push(search.sql);
    params.push(...search.params);
  }

  const clause = where.join(' AND ');
  const total = (
    db
      .prepare(`SELECT count(*) AS n FROM translation_units u WHERE ${clause}`)
      .get(...params) as { n: number }
  ).n;

  const rows = db
    .prepare(
      `WITH page AS (
         SELECT u.id FROM translation_units u
          WHERE ${clause}
          ORDER BY u.ordinal
          LIMIT ? OFFSET ?)
       SELECT u.id, u.msgid, u.msgid_plural AS msgidPlural, u.msgctxt,
              u.msgstr, u.msgstr_plural AS msgstrPlural, u.state, u.provenance,
              (SELECT CASE WHEN g.pos IS NULL THEN 'termbank' ELSE 'sozluk' END
                 FROM glossary_entries g WHERE g.id = u.glossary_entry_id) AS filledFrom,
              u.suggestion, u.upstream, u.blocked
         FROM page JOIN translation_units u ON u.id = page.id
        ORDER BY u.ordinal`,
    )
    .all(...params, filter.limit ?? 100, filter.offset ?? 0) as UnitSource[];

  const overrides = overridesByUnit(db, projectId);
  const enrichRow = enricher(db, projectId);
  return {
    rows: rows.map((row) => enrichRow(row, overrides.get(row.id))),
    total,
    counts: countViews(db, projectId),
  };
}

type UnitSource = Omit<UnitRow, 'failures' | 'warnings' | 'candidates' | 'structured'> & { blocked: number };

/** One pass over the project, so the buttons can carry their own numbers. */
function countViews(db: Db, projectId: number): Record<QueueView, number> {
  const row = db
    .prepare(
      `SELECT count(*) AS all_,
              sum(u.state = 'untranslated') AS untranslated,
              sum(u.state = 'review' AND (u.suggestion IS NULL OR u.suggestion <> 'fuzzy')) AS waiting,
              sum(u.suggestion = 'fuzzy' AND u.state = 'review') AS fuzzy,
              sum(u.state = 'ok') AS translated,
              sum(u.blocked = 1) AS blocked,
              sum(u.upstream = 'current' AND u.provenance IS NULL) AS upstream
         FROM translation_units u WHERE u.project_id = ?`,
    )
    .get(projectId) as Record<string, number | null>;

  return {
    all: row.all_ ?? 0,
    untranslated: row.untranslated ?? 0,
    waiting: row.waiting ?? 0,
    fuzzy: row.fuzzy ?? 0,
    translated: row.translated ?? 0,
    blocked: row.blocked ?? 0,
    upstream: row.upstream ?? 0,
  };
}

/**
 * What a bulk action applies to. A filter travels as a filter rather than as the
 * ids it stands for, so approving a whole view costs one request.
 */
export type BulkTarget = { ids: readonly number[] } | { filter: UnitFilter };

/** The `WHERE` a target stands for, over `translation_units u`. */
function targetClause(
  projectId: number,
  target: BulkTarget,
): { clause: string; params: unknown[] } {
  const params: unknown[] = [projectId];

  if ('ids' in target) {
    // The ids travel as one JSON parameter rather than one `?` each, so no list
    // of picked rows can reach SQLite's limit on host parameters, and the lookup
    // still goes by primary key.
    params.push(JSON.stringify(target.ids));
    // `1 = 0` rather than an empty `IN ()`, which SQLite will not parse.
    return {
      clause:
        target.ids.length > 0
          ? `u.project_id = ? AND u.id IN (SELECT value FROM json_each(?))`
          : '1 = 0',
      params: target.ids.length > 0 ? params : [],
    };
  }

  const { filter } = target;
  const where = ['u.project_id = ?', VIEW[filter.view ?? 'all']];
  if (filter.search) {
    const search = searchClause(filter.search, filter.scope, filter.caseSensitive);
    where.push(search.sql);
    params.push(...search.params);
  }
  return { clause: where.join(' AND '), params };
}

/** Every unit a filter matches, for the actions that cannot be one `UPDATE`. */
export function unitIdsFor(db: Db, projectId: number, filter: UnitFilter): number[] {
  const { clause, params } = targetClause(projectId, { filter });
  return db
    .prepare(`SELECT u.id FROM translation_units u WHERE ${clause}`)
    .all(...params)
    .map((row) => (row as { id: number }).id);
}

/**
 * Approve or clear a set of units. Approving skips whatever the checks blocked;
 * clearing empties the unit and returns it to `untranslated`, so it exports
 * nothing and the next translation run picks it up.
 */
export function bulkSetState(
  db: Db,
  projectId: number,
  target: BulkTarget,
  action: 'approve' | 'unapprove' | 'clear',
): { changed: number; skipped: number } {
  const { clause, params } = targetClause(projectId, target);

  return db.transaction(() => {
    const matched = (
      db
        .prepare(`SELECT count(*) AS n FROM translation_units u WHERE ${clause}`)
        .get(...params) as { n: number }
    ).n;

    const changed =
      action === 'approve'
        ? db
            .prepare(
              `UPDATE translation_units AS u
                  SET state = 'ok', suggestion = NULL, updated_at = datetime('now')
                WHERE ${clause} AND u.blocked = 0 AND u.msgstr IS NOT NULL AND u.msgstr <> ''`,
            )
            .run(...params).changes
        : action === 'unapprove'
          ? // Back to waiting; the text, provenance and checks are not touched.
            db
              .prepare(
                `UPDATE translation_units AS u
                    SET state = 'review', updated_at = datetime('now')
                  WHERE ${clause} AND u.state = 'ok'`,
              )
              .run(...params).changes
          : db
            .prepare(
              `UPDATE translation_units AS u
                  SET msgstr = NULL, msgstr_plural = NULL, state = 'untranslated',
                      provenance = NULL, glossary_entry_id = NULL, blocked = 0,
                      suggestion = NULL, updated_at = datetime('now')
                WHERE ${clause}`,
            )
            .run(...params).changes;

    return { changed, skipped: matched - changed };
  })();
}

export interface AddUnitsToGlossaryResult {
  added: number;
  /** Already in the glossary, so left as they were. */
  skipped: number;
  empty: number;
  /** Units not in state `ok`: only approved translations may enter the glossary. */
  skippedNotApproved: number;
  entries: { id: number; sourceText: string; pos: string; added: boolean }[];
}

/**
 * Add translation units to the glossary (terminology, pos IS NOT NULL).
 * Does not overwrite existing glossary terms (INSERT OR IGNORE). Only units the
 * owner has approved (`state = 'ok'`) are added; the rest are counted in
 * `skippedNotApproved`.
 */
export function addUnitsToGlossary(
  db: Db,
  projectId: number,
  target: BulkTarget,
  options: {
    pos?: string | undefined;
    translation?: string | undefined;
    translationPlural?: string | undefined;
  } = {},
): AddUnitsToGlossaryResult {
  const { clause, params } = targetClause(projectId, target);

  const projectTagRow = db
    .prepare(`SELECT tag_id FROM project_tags WHERE project_id = ? LIMIT 1`)
    .get(projectId) as { tag_id: number } | undefined;
  const tagId = projectTagRow?.tag_id ?? defaultTagId(db);

  const fixedPos = options.pos && options.pos !== 'auto' ? options.pos.trim() : null;

  const units = db
    .prepare(
      `SELECT u.id, u.msgid AS sourceText,
              u.msgid_plural AS sourcePlural, u.msgstr AS translation,
              u.msgstr_plural AS translationPlural, u.state
         FROM translation_units u
        WHERE ${clause}`,
    )
    .all(...params) as {
      id: number;
      state: string;
      sourceText: string;
      sourcePlural: string | null;
      translation: string | null;
      translationPlural: string | null;
    }[];

  const insert = db.prepare(
    `INSERT INTO glossary_entries
       (source_hash, source_text, source_plural, msgctxt, tag_id,
        translation, translation_plural, pos, note, origin, is_official, provenance)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, NULL, 'owner', 0, 'project')
     ${KEEP_TERM_SQL}`,
  );

  return db.transaction(() => {
    let added = 0;
    let skipped = 0;
    let empty = 0;
    let skippedNotApproved = 0;
    const entries: { id: number; sourceText: string; pos: string; added: boolean }[] = [];

    for (const unit of units) {
      if (unit.state !== 'ok') {
        skippedNotApproved += 1;
        continue;
      }
      const translation =
        options.translation !== undefined && units.length === 1
          ? options.translation.trim()
          : (unit.translation ?? '').trim();
      const translationPlural =
        options.translationPlural !== undefined && units.length === 1
          ? options.translationPlural.trim()
          : (unit.translationPlural ?? '').trim();

      if (!translation) {
        empty += 1;
        continue;
      }

      const itemPos = fixedPos ?? inferPos(db, unit.sourceText, translation);
      const stored = storedTerm(db, {
        source: unit.sourceText,
        sourcePlural: unit.sourcePlural,
        translation,
        translationPlural,
      });
      const res = insert.run(
        stored.hash,
        stored.source,
        stored.sourcePlural,
        tagId,
        stored.translation,
        stored.translationPlural,
        itemPos,
      );

      if (res.changes > 0) {
        added += 1;
        entries.push({ id: unit.id, sourceText: unit.sourceText, pos: itemPos, added: true });
      } else {
        skipped += 1;
        entries.push({ id: unit.id, sourceText: unit.sourceText, pos: itemPos, added: false });
      }
    }

    return { added, skipped, empty, skippedNotApproved, entries };
  })();
}

export interface TmSuggestion {
  source: string;
  translation: string;
  translationPlural: string | null;
  similarity: number;
  tag?: string;
}

export interface GlossarySuggestion {
  id: number;
  source: string;
  translation: string;
  translationPlural: string | null;
  pos: string | null;
  note: string | null;
  tag: string | null;
  isOfficial: boolean;
}

/** What the detail panel shows for one unit. */
export interface UnitDetail {
  msgid: string;
  refs: string | null;
  extractedComments: string | null;
  usageSurface: string | null;
  /** What translate.wordpress.org had at import or reload; null when unknown or untranslated there. */
  upstreamMsgstr: string | null;
  upstreamMsgstrPlural: string | null;
  /** The "Terim Bankası" list: read-only store rows (pos IS NULL), ignored ones excluded. */
  suggestions: TmSuggestion[];
  terms: Term[];
  /** The "Sözlük" list: owner and official terms (pos IS NOT NULL), variant matches included. */
  glossaryTerms: GlossarySuggestion[];
  /** The "AI Hafızası" list: translations the model has already given for this source. */
  aiMemory: AiMemorySuggestion[];
}

export interface AiMemorySuggestion {
  translation: string;
  translationPlural: string | null;
  model: string | null;
  engine: string | null;
}

/**
 * What the model already said about this source, newest first. Read straight from
 * `ai_memory` by `source_text` (`idx_ai_memory_source`); the stored answer is the
 * bare translation, so the source's own surrounding whitespace is put back on.
 */
export function findAiMemorySuggestions(db: Db, msgid: string, msgidPlural: string | null): AiMemorySuggestion[] {
  const shape = affixes(msgid);
  const pluralShape = msgidPlural === null ? null : affixes(msgidPlural);
  const rows = db
    .prepare(
      `SELECT answer, model, engine FROM ai_memory
        WHERE kind = 'translation' AND source_text = ?
        ORDER BY created_at DESC, id DESC LIMIT 20`,
    )
    .all(shape.core) as { answer: string; model: string | null; engine: string | null }[];

  const seen = new Set<string>();
  const out: AiMemorySuggestion[] = [];
  for (const row of rows) {
    let stored: { t?: unknown; tp?: unknown };
    try {
      stored = JSON.parse(row.answer) as { t?: unknown; tp?: unknown };
    } catch {
      continue;
    }
    if (typeof stored.t !== 'string' || stored.t === '') continue;
    const translation = reapply(stored.t, shape);
    const translationPlural =
      typeof stored.tp === 'string' && stored.tp !== '' && pluralShape
        ? reapply(stored.tp, pluralShape)
        : null;
    const key = `${translation}\u0000${translationPlural ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ translation, translationPlural, model: row.model, engine: row.engine });
  }
  return out;
}

/**
 * Longest source a translation-memory suggestion is searched for.
 *
 * Fuzzy matching costs a candidate query and a Levenshtein pass per candidate,
 * and both grow with the string; past this length it is a pause on the event loop
 * for a suggestion nobody reads. Exact matches are still offered.
 */
export const MAX_FUZZY_SOURCE_LENGTH = 300;

/** Similarity a suggestion needs, as a percentage after rounding. */
const MIN_SUGGESTION_PERCENT = 85;

/**
 * Similarity in 0..1, or 0 when it cannot reach `minSimilarity`.
 *
 * The edit distance is at least the difference in length, and the row minimum of
 * the table never decreases, so both settle "too different" without finishing the
 * table. What is returned for a pair that does reach the bar is exact.
 */
function calculateSimilarity(a: string, b: string, minSimilarity = 0): number {
  if (a === b) return 1.0;
  const la = a.length;
  const lb = b.length;
  if (la === 0 || lb === 0) return 0;
  const maxL = Math.max(la, lb);
  const minL = Math.min(la, lb);
  if (minL / maxL < 0.65) return 0;

  // One of slack, so rounding in the bound can never reject a pair that qualifies.
  const maxDistance = Math.floor(maxL * (1 - minSimilarity)) + 1;
  if (maxL - minL > maxDistance) return 0;

  let prev = new Int32Array(lb + 1);
  let curr = new Int32Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;

  for (let i = 1; i <= la; i++) {
    curr[0] = i;
    let rowMin = i;
    const codeA = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j++) {
      const cost = codeA === b.charCodeAt(j - 1) ? 0 : 1;
      const value = Math.min(
        prev[j]! + 1,
        curr[j - 1]! + 1,
        prev[j - 1]! + cost,
      );
      curr[j] = value;
      if (value < rowMin) rowMin = value;
    }
    if (rowMin > maxDistance) return 0;
    const temp = prev;
    prev = curr;
    curr = temp;
  }
  return Math.max(0, (maxL - prev[lb]!) / maxL);
}

/**
 * An entry's translation as it reads for THIS unit when the entry matched it only
 * as a variant (case or edge punctuation): the same re-edging and re-casing the
 * fill writes (`carryVariant`). Entries with a different source text (fuzzy
 * neighbours) and exact matches are returned untouched.
 */
function forUnit(msgid: string, entrySource: string, translation: string): string {
  const unit = affixes(msgid).core;
  const entry = affixes(entrySource).core;
  if (unit === entry || variantText(unit) !== variantText(entry)) return translation;
  return carryVariant(unit, entry, translation);
}

export function findTmSuggestions(db: Db, projectId: number, msgid: string): TmSuggestion[] {
  const normTarget = msgid.trim().toLowerCase();
  const cleanTarget = normTarget.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');

  const suggestions: TmSuggestion[] = [];
  const seen = new Set<string>();
  const baseTagId = defaultTagId(db);

  // 1. Exact matches for the whole string (%100)
  const exactRows = db
    .prepare(
      `SELECT g.source_text AS source, g.translation, g.translation_plural AS translationPlural,
              t.name AS tag
         FROM glossary_entries g
         JOIN tags t ON t.id = g.tag_id
        WHERE g.source_text = ? AND g.pos IS NULL AND g.ignored = 0
        GROUP BY g.translation, ifnull(g.translation_plural, '')
        ORDER BY (g.origin = 'owner') DESC,
                 (g.tag_id IN (SELECT tag_id FROM project_tags WHERE project_id = ?)) DESC,
                 (g.tag_id = ?) DESC,
                 g.id ASC`,
    )
    .all(msgid, projectId, baseTagId) as { source: string; translation: string; translationPlural: string | null; tag: string }[];

  for (const r of exactRows) {
    const key = `${r.translation}\u0000${r.translationPlural ?? ''}`;
    if (!seen.has(key)) {
      seen.add(key);
      suggestions.push({
        source: r.source,
        translation: r.translation,
        translationPlural: r.translationPlural,
        similarity: 100,
        tag: r.tag,
      });
    }
  }

  // 2. Fuzzy matches (>= 85% similarity) for the whole string
  if (msgid.length >= 3 && msgid.length <= MAX_FUZZY_SOURCE_LENGTH) {
    const minLen = Math.floor(msgid.length * 0.70);
    const maxLen = Math.ceil(msgid.length / 0.70);

    const words = (msgid.match(/[A-Za-z0-9]+/g) || [])
      .filter((w) => w.length >= 3)
      .sort((a, b) => b.length - a.length)
      .slice(0, 3);

    let query = `
      SELECT g.source_text AS source, g.translation, g.translation_plural AS translationPlural,
             t.name AS tag
        FROM glossary_entries g
        JOIN tags t ON t.id = g.tag_id
       WHERE g.pos IS NULL AND g.ignored = 0
         AND (
           g.tag_id IN (SELECT tag_id FROM project_tags WHERE project_id = ?)
           OR g.tag_id = ?
           OR (SELECT count(*) FROM project_tags WHERE project_id = ?) = 0
         )
         AND length(g.source_text) BETWEEN ? AND ?
    `;
    const params: (number | string)[] = [projectId, baseTagId, projectId, minLen, maxLen];
    const orderParams: number[] = [];

    if (words.length > 0) {
      const likeClauses = words.map(() => 'g.source_text LIKE ?').join(' OR ');
      query += ` AND (${likeClauses})`;
      for (const w of words) params.push(`%${w}%`);
    }
    // Closest in length first, then oldest: which 400 are examined must not depend
    // on whatever order SQLite happened to visit the rows in.
    query += ' ORDER BY abs(length(g.source_text) - ?), g.id LIMIT 400';
    orderParams.push(msgid.length);

    const fuzzyCandidates = db.prepare(query).all(...params, ...orderParams) as {
      source: string;
      translation: string;
      translationPlural: string | null;
      tag: string;
    }[];

    for (const r of fuzzyCandidates) {
      const normSource = r.source.trim().toLowerCase();
      const cleanSource = normSource.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');

      let sim = calculateSimilarity(normTarget, normSource, (MIN_SUGGESTION_PERCENT - 0.5) / 100);
      if (cleanTarget === cleanSource && sim < 0.90) {
        sim = 0.92;
      }
      const pct = Math.round(sim * 100);
      if (pct >= MIN_SUGGESTION_PERCENT) {
        const key = `${r.translation}\u0000${r.translationPlural ?? ''}`;
        if (!seen.has(key)) {
          seen.add(key);
          suggestions.push({
            source: r.source,
            translation: forUnit(msgid, r.source, r.translation),
            translationPlural: r.translationPlural,
            similarity: pct,
            tag: r.tag,
          });
        }
      }
    }
  }

  suggestions.sort((a, b) => b.similarity - a.similarity);
  return suggestions.slice(0, 8);
}

/**
 * The SQL of the terminology lookup. Exported so a test can read its query plan:
 * a folded lookup must hit `idx_glossary_fold` (an index SEARCH), and an exact
 * one `idx_glossary_list`; neither may scan the glossary calling `fold` per row.
 * Folding already equates every exact match, so the exact branch is only needed
 * when a long source is looked up without folding.
 */
export function glossarySuggestionsSql(folded: boolean, foldedClean: boolean): string {
  const match = folded
    ? foldedClean
      ? 'fold(g.source_text) IN (fold(?), fold(?))'
      : 'fold(g.source_text) = fold(?)'
    : 'g.source_text = ?';

  return `
    SELECT g.id, g.source_text AS source, g.translation,
           g.translation_plural AS translationPlural, g.source_plural AS sourcePlural,
           g.pos, g.note, t.name AS tag, g.is_official AS isOfficial
      FROM glossary_entries g
      LEFT JOIN tags t ON t.id = g.tag_id
     WHERE g.pos IS NOT NULL
       AND ${match}
       AND (
         g.tag_id IS NULL
         OR (SELECT count(*) FROM project_tags WHERE project_id = ?) = 0
         OR g.tag_id IN (SELECT tag_id FROM project_tags WHERE project_id = ?)
         OR g.is_official = 1
       )
     ORDER BY (g.source_text = ?) DESC, (g.is_official = 1) DESC, g.id ASC
  `;
}

export function findGlossarySuggestions(
  db: Db,
  projectId: number,
  msgid: string,
  msgidPlural: string | null = null,
): GlossarySuggestion[] {
  const norm = msgid.trim();
  const clean = norm.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, '');
  // The folded comparison is served by an expression index on `fold(source_text)`,
  // so it no longer scans; a long source is still only looked up exactly.
  const folded = norm.length <= MAX_FUZZY_SOURCE_LENGTH;
  const foldedClean = Boolean(folded && clean && clean !== norm);

  const query = glossarySuggestionsSql(folded, foldedClean);

  const params: (string | number)[] = [
    termSource(norm),
    ...(foldedClean ? [clean] : []),
    projectId,
    projectId,
    termSource(norm),
  ];

  const rows = db.prepare(query).all(...params) as {
    id: number;
    source: string;
    translation: string;
    translationPlural: string | null;
    sourcePlural: string | null;
    pos: string | null;
    note: string | null;
    tag: string | null;
    isOfficial: number;
  }[];

  // The wording the fill would write: re-edged and re-cased, then in sentence case.
  return rows.map(({ sourcePlural, ...r }) => ({
    ...r,
    translation: sentenceStart(msgid.trim(), forUnit(msgid, r.source, r.translation)),
    translationPlural:
      r.translationPlural !== null && sourcePlural !== null && msgidPlural !== null
        ? sentenceStart(msgidPlural.trim(), forUnit(msgidPlural, sourcePlural, r.translationPlural))
        : r.translationPlural,
    isOfficial: r.isOfficial === 1,
  }));
}

export function unitDetail(db: Db, unitId: number): UnitDetail {
  const row = db
    .prepare(
      `SELECT project_id AS projectId, msgid, msgid_plural AS msgidPlural, refs, extracted_comments AS extractedComments,
              usage_surface AS usageSurface, upstream_msgstr AS upstreamMsgstr,
              upstream_msgstr_plural AS upstreamMsgstrPlural
         FROM translation_units WHERE id = ?`,
    )
    .get(unitId) as
    | {
        projectId: number;
        msgid: string;
        msgidPlural: string | null;
        refs: string | null;
        extractedComments: string | null;
        usageSurface: string | null;
        upstreamMsgstr: string | null;
        upstreamMsgstrPlural: string | null;
      }
    | undefined;

  if (!row) throw notFound(`No translation unit with id ${unitId}.`);

  return {
    msgid: row.msgid,
    refs: row.refs,
    extractedComments: row.extractedComments,
    usageSurface: row.usageSurface,
    upstreamMsgstr: row.upstreamMsgstr,
    upstreamMsgstrPlural: row.upstreamMsgstrPlural,
    suggestions: findTmSuggestions(db, row.projectId, row.msgid),
    terms: [],
    glossaryTerms: findGlossarySuggestions(db, row.projectId, row.msgid, row.msgidPlural),
    aiMemory: findAiMemorySuggestions(db, row.msgid, row.msgidPlural),
  };
}

export interface SaveResult {
  unit: UnitRow;
  /** Set when the quality checks refused the translation. */
  blocked?: CheckFailure[];
}

/**
 * Store a translation, and settle the unit only if asked to.
 *
 * A failing translation is stored so the work is not lost, but the unit stays in
 * `review` until it passes the checks or the owner records an exception.
 *
 * @param approve `false` keeps the unit waiting, which is what saving an edit
 * without deciding on it means. Passing the checks is not the same as being
 * approved.
 */
/** Bare `\n` back to `\r\n` when the source writes every line break as CRLF. */
export function restoreLineEndings(source: string, text: string): string {
  if (!source.includes('\r\n') || /(?<!\r)\n/.test(source)) return text;
  return text.replace(/(?<!\r)\n/g, '\r\n');
}

export function saveUnit(
  db: Db,
  unitId: number,
  edit: { msgstr?: string; msgstrPlural?: string } = {},
  approve = false,
): SaveResult {
  const current = db
    .prepare(
      `SELECT project_id AS projectId, msgid, msgid_plural AS msgidPlural,
              msgstr, msgstr_plural AS msgstrPlural
         FROM translation_units WHERE id = ?`,
    )
    .get(unitId) as
    | { projectId: number; msgid: string; msgidPlural: string | null; msgstr: string | null; msgstrPlural: string | null }
    | undefined;

  if (!current) throw notFound(`No translation unit with id ${unitId}.`);

  // A browser textarea cannot hold `\r\n`: it hands back `\n`. Where the source
  // uses CRLF throughout, an edit's bare line feeds are that loss, not a choice,
  // so they are restored before the checks compare whitespace byte for byte.
  const msgstr =
    edit.msgstr !== undefined ? restoreLineEndings(current.msgid, edit.msgstr) : (current.msgstr ?? '');
  const msgstrPlural =
    edit.msgstrPlural !== undefined
      ? restoreLineEndings(current.msgidPlural ?? current.msgid, edit.msgstrPlural)
      : (current.msgstrPlural ?? undefined);

  const failures = checkTranslation({
    ordinal: 0,
    msgid: current.msgid,
    ...(current.msgidPlural ? { msgidPlural: current.msgidPlural } : {}),
    msgstr,
    ...(msgstrPlural ? { msgstrPlural } : {}),
  });

  const overridden = new Set(
    (db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`).all(unitId) as { rule: string }[])
      .map((row) => row.rule),
  );
  const blocking = failures.filter((failure) => !overridden.has(failure.rule));

  // An empty translation is not a translation: the unit goes back to
  // untranslated, so it exports nothing and the next run picks it up. This is
  // what rejecting a string does.
  if (msgstr === '') {
    db.prepare(
      `UPDATE translation_units
          SET msgstr = NULL, msgstr_plural = NULL, state = 'untranslated',
              provenance = NULL, glossary_entry_id = NULL, blocked = 0,
              suggestion = NULL, updated_at = datetime('now')
        WHERE id = ?`,
    ).run(unitId);
    return { unit: getUnit(db, current.projectId, unitId) };
  }

  db.prepare(
    `UPDATE translation_units
        SET msgstr = ?, msgstr_plural = ?, state = ?, blocked = ?,
            provenance = CASE WHEN ? THEN 'human' ELSE provenance END,
            suggestion = CASE WHEN ? THEN NULL ELSE suggestion END,
            updated_at = datetime('now')
      WHERE id = ?`,
  ).run(
    msgstr,
    msgstrPlural ?? null,
    blocking.length === 0 && approve ? 'ok' : 'review',
    blocking.length === 0 ? 0 : 1,
    edit.msgstr !== undefined ? 1 : 0,
    // Saving an edit or approving makes the text the owner's, not a suggestion.
    edit.msgstr !== undefined || (blocking.length === 0 && approve) ? 1 : 0,
    unitId,
  );

  const unit = getUnit(db, current.projectId, unitId);
  return blocking.length === 0 ? { unit } : { unit, blocked: blocking };
}

export interface ReplaceResult {
  /** Units in scope whose translation contains the text. */
  matched: number;
  /** Of those, how many were written. Zero on a preview. */
  changed: number;
  /** Of those written, how many the quality checks now refuse. */
  blocked: number;
  /** Of those written, how many ended up empty and went back to untranslated. */
  cleared: number;
}

/**
 * Replace text inside translations, across whatever the queue is currently showing.
 *
 * Literal and case-sensitive: a replacement is applied to thousands of rows at
 * once and matching loosely is how the wrong ones get rewritten. Only `msgstr` and
 * its plural are touched — never the source — and every unit written goes back to
 * `review` exactly as editing one by hand does, because the text is no longer the
 * one that was approved.
 *
 * @param preview counts without writing, so the size of the change is known first.
 */
export function replaceInTranslations(
  db: Db,
  projectId: number,
  target: BulkTarget,
  find: string,
  replace: string,
  preview = false,
  caseSensitive = true,
): ReplaceResult {
  if (find === '') throw badRequest('Aranacak metin boş olamaz.');

  // Literal on both sides: the replacement is applied through a function, so
  // `$&`, `$$` and the like are written as typed rather than expanded.
  const doReplace = createReplacer(find, replace, caseSensitive);

  const { clause, params } = targetClause(projectId, target);
  const rows = db
    .prepare(
      `SELECT u.id, u.msgid, u.msgid_plural AS msgidPlural, u.msgstr,
              u.msgstr_plural AS msgstrPlural
         FROM translation_units u
        WHERE ${clause} AND u.msgstr IS NOT NULL AND u.msgstr <> ''`,
    )
    .all(...params) as {
    id: number;
    msgid: string;
    msgidPlural: string | null;
    msgstr: string;
    msgstrPlural: string | null;
  }[];

  const write = db.prepare(
    `UPDATE translation_units
        SET msgstr = ?, msgstr_plural = ?, state = 'review', blocked = ?,
            provenance = 'human', updated_at = datetime('now')
      WHERE id = ?`,
  );
  // Same as `saveUnit` with an empty translation: back to untranslated.
  const clear = db.prepare(
    `UPDATE translation_units
        SET msgstr = NULL, msgstr_plural = NULL, state = 'untranslated',
            provenance = NULL, glossary_entry_id = NULL, blocked = 0,
            updated_at = datetime('now')
      WHERE id = ?`,
  );
  const exceptions = db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`);

  return db.transaction((): ReplaceResult => {
    let matched = 0;
    let changed = 0;
    let blocked = 0;
    let cleared = 0;

    for (const row of rows) {
      const msgstr = doReplace(row.msgstr);
      const msgstrPlural = row.msgstrPlural ? doReplace(row.msgstrPlural) : null;
      if (msgstr === row.msgstr && msgstrPlural === row.msgstrPlural) continue;

      matched += 1;
      if (preview) continue;

      if (msgstr === '') {
        clear.run(row.id);
        changed += 1;
        cleared += 1;
        continue;
      }

      const overridden = new Set(
        (exceptions.all(row.id) as { rule: string }[]).map((exception) => exception.rule),
      );
      const blocking = isBlocked({ ...row, msgstr, msgstrPlural }, overridden);

      write.run(msgstr, msgstrPlural, blocking ? 1 : 0, row.id);
      changed += 1;
      if (blocking) blocked += 1;
    }

    return { matched, changed, blocked, cleared };
  })();
}

/** One unit, enriched the same way the queue enriches its page. */
export function getUnit(db: Db, projectId: number, unitId: number): UnitRow {
  const row = db
    .prepare(
      `SELECT u.id, u.msgid, u.msgid_plural AS msgidPlural, u.msgctxt,
              u.msgstr, u.msgstr_plural AS msgstrPlural, u.state, u.provenance,
              (SELECT CASE WHEN g.pos IS NULL THEN 'termbank' ELSE 'sozluk' END
                 FROM glossary_entries g WHERE g.id = u.glossary_entry_id) AS filledFrom,
              u.suggestion, u.upstream, u.blocked
         FROM translation_units u WHERE u.id = ?`,
    )
    .get(unitId) as UnitSource | undefined;
  if (!row) throw notFound(`No translation unit with id ${unitId}.`);

  const rules = (
    db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`).all(unitId) as { rule: string }[]
  ).map((exception) => exception.rule);
  return enricher(db, projectId)(row, new Set(rules));
}

/**
 * Whether the checks, less the unit's recorded exceptions, still refuse this
 * translation. The one definition behind the stored `blocked` flag, so every writer
 * that stores it agrees with what the panel shows.
 */
function isBlocked(
  unit: { msgid: string; msgidPlural: string | null; msgstr: string | null; msgstrPlural: string | null },
  overridden: ReadonlySet<string>,
): boolean {
  if (unit.msgstr === null || unit.msgstr === '') return false;
  return checkTranslation({
    ordinal: 0,
    msgid: unit.msgid,
    ...(unit.msgidPlural ? { msgidPlural: unit.msgidPlural } : {}),
    msgstr: unit.msgstr,
    ...(unit.msgstrPlural ? { msgstrPlural: unit.msgstrPlural } : {}),
  }).some((failure) => !overridden.has(failure.rule));
}

/**
 * Recompute the stored `blocked` column from the live checks and the recorded
 * exceptions, for one project or for every unit. Export and bulk approve trust the
 * column, so anything that lets it drift has to be repaired from here.
 *
 * @returns how many units changed.
 */
export function recomputeBlocked(db: Db, projectId?: number): number {
  const exceptions = new Map<number, Set<string>>();
  for (const row of db
    .prepare(
      `SELECT e.unit_id AS unitId, e.rule
         FROM qa_exceptions e JOIN translation_units u ON u.id = e.unit_id
        WHERE ? IS NULL OR u.project_id = ?`,
    )
    .all(projectId ?? null, projectId ?? null) as { unitId: number; rule: string }[]) {
    const rules = exceptions.get(row.unitId) ?? exceptions.set(row.unitId, new Set()).get(row.unitId)!;
    rules.add(row.rule);
  }

  // Paged by id so a large catalogue is never held whole, and the rows read are
  // never the ones being written.
  const page = db.prepare(
    `SELECT id, msgid, msgid_plural AS msgidPlural, msgstr, msgstr_plural AS msgstrPlural, blocked
       FROM translation_units
      WHERE id > ? AND (? IS NULL OR project_id = ?)
      ORDER BY id LIMIT 1000`,
  );
  const write = db.prepare(`UPDATE translation_units SET blocked = ? WHERE id = ?`);
  const none: ReadonlySet<string> = new Set();

  return db.transaction((): number => {
    let changed = 0;
    let last = 0;
    for (;;) {
      const rows = page.all(last, projectId ?? null, projectId ?? null) as {
        id: number;
        msgid: string;
        msgidPlural: string | null;
        msgstr: string | null;
        msgstrPlural: string | null;
        blocked: number;
      }[];
      if (rows.length === 0) return changed;
      for (const row of rows) {
        const live = isBlocked(row, exceptions.get(row.id) ?? none) ? 1 : 0;
        if (live !== row.blocked) {
          write.run(live, row.id);
          changed += 1;
        }
        last = row.id;
      }
    }
  })();
}

/** `app_settings` key holding the `QUALITY_RULES_VERSION` the stored `blocked` column was computed under. */
export const BLOCKED_RULES_KEY = 'blocked_rules_version';

/**
 * Recompute `blocked` once after the blocking rules changed. Runs at server
 * start-up: when the stored marker differs from `QUALITY_RULES_VERSION` the whole
 * column is recomputed and the marker is written. Only `blocked` is written. A
 * failure is logged and leaves the marker unset, so the next start retries.
 *
 * @returns how many units changed, or null when the marker already matched.
 */
export function recomputeBlockedIfRulesChanged(db: Db): number | null {
  if (getAppSetting(db, BLOCKED_RULES_KEY) === QUALITY_RULES_VERSION) return null;
  try {
    const changed = recomputeBlocked(db);
    setAppSetting(db, BLOCKED_RULES_KEY, QUALITY_RULES_VERSION);
    if (changed > 0) {
      logMessage(db, {
        level: 'info',
        category: 'quality',
        message: `Kalite kuralları güncellendi; ${changed} satırın engel durumu yeniden hesaplandı.`,
      });
    }
    return changed;
  } catch (error) {
    logMessage(db, {
      level: 'error',
      category: 'quality',
      message: 'Engel durumu yeniden hesaplanamadı.',
      details: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

/**
 * Record a deliberate exception so a blocked string can be approved. The unit's
 * stored `blocked` flag is recomputed in the same transaction, because the queue,
 * the export and bulk approve all read the flag rather than re-running the checks.
 */
export function overrideCheck(db: Db, unitId: number, rule: string, reason: string): void {
  if (typeof rule !== 'string' || rule === '') throw badRequest('Kural adı gerekli.');
  if (typeof reason !== 'string') throw badRequest('Gerekçe gerekli.');

  db.transaction(() => {
    const unit = db
      .prepare(
        `SELECT msgid, msgid_plural AS msgidPlural, msgstr, msgstr_plural AS msgstrPlural
           FROM translation_units WHERE id = ?`,
      )
      .get(unitId) as
      | { msgid: string; msgidPlural: string | null; msgstr: string | null; msgstrPlural: string | null }
      | undefined;
    if (!unit) throw notFound(`No translation unit with id ${unitId}.`);

    db.prepare(
      `INSERT INTO qa_exceptions (unit_id, rule, reason) VALUES (?, ?, ?)
       ON CONFLICT (unit_id, rule) DO UPDATE SET reason = excluded.reason`,
    ).run(unitId, rule, reason);

    const overridden = new Set(
      (db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`).all(unitId) as { rule: string }[])
        .map((row) => row.rule),
    );
    db.prepare(`UPDATE translation_units SET blocked = ? WHERE id = ?`).run(
      isBlocked(unit, overridden) ? 1 : 0,
      unitId,
    );
  })();
}

/** All recorded exceptions for a project in one query, rather than one per row. */
function overridesByUnit(db: Db, projectId: number): Map<number, Set<string>> {
  const rows = db
    .prepare(
      `SELECT e.unit_id AS unitId, e.rule
         FROM qa_exceptions e
         JOIN translation_units u ON u.id = e.unit_id
        WHERE u.project_id = ?`,
    )
    .all(projectId) as { unitId: number; rule: string }[];

  const byUnit = new Map<number, Set<string>>();
  for (const row of rows) {
    const rules = byUnit.get(row.unitId) ?? byUnit.set(row.unitId, new Set()).get(row.unitId)!;
    rules.add(row.rule);
  }
  return byUnit;
}

/**
 * Turns rows into `UnitRow`s for one project. The glossary statement is prepared
 * once, on first use, and the default tag is looked up once — not once per row —
 * and neither happens at all for a page with no glossary-filled units.
 */
function enricher(
  db: Db,
  projectId: number,
): (row: UnitSource, overridden?: Set<string>) => UnitRow {
  let candidates: Statement | null = null;
  let baseTagId = 0;

  const candidatesFor = (msgid: string): Candidate[] => {
    if (candidates === null) {
      baseTagId = defaultTagId(db);
      candidates = db.prepare(CANDIDATES_SQL);
    }
    return rankCandidates(candidates.all(msgid, projectId, baseTagId) as Candidate[]);
  };

  return (row, overridden = new Set()) => {
    const failures =
      row.msgstr === null
        ? []
        : checkTranslation({
            ordinal: 0,
            msgid: row.msgid,
            ...(row.msgidPlural ? { msgidPlural: row.msgidPlural } : {}),
            msgstr: row.msgstr,
            ...(row.msgstrPlural ? { msgstrPlural: row.msgstrPlural } : {}),
          });

    const warnings =
      row.msgstr === null
        ? []
        : checkWarnings({
            ordinal: 0,
            msgid: row.msgid,
            ...(row.msgidPlural ? { msgidPlural: row.msgidPlural } : {}),
            msgstr: row.msgstr,
            ...(row.msgstrPlural ? { msgstrPlural: row.msgstrPlural } : {}),
          });

    return {
      ...row,
      failures: failures.filter((failure) => !overridden.has(failure.rule)),
      warnings,
      // Offered whenever the glossary filled the unit, so the alternatives to
      // what it chose stay one keystroke away.
      candidates: row.provenance === 'glossary' ? candidatesFor(row.msgid) : [],
      structured:
        STRUCTURE.test(row.msgid) || row.msgidPlural !== null || row.msgid.length > 80,
    };
  };
}

type Statement = { all(...params: unknown[]): unknown[] };

/**
 * The glossary's translations of a string, ordered the way `applyGlossary` ranks
 * them, so the first is the one already filled in.
 */
const CANDIDATES_SQL = `SELECT g.translation, t.name AS tag
         FROM glossary_entries g
         JOIN tags t ON t.id = g.tag_id
         LEFT JOIN glossary_entry_sources s ON s.entry_id = g.id
         LEFT JOIN trusted_sources ts ON ts.id = s.trusted_source_id
        WHERE g.source_text = ? AND g.pos IS NULL AND g.ignored = 0
        GROUP BY g.id
        ORDER BY (g.origin = 'owner') DESC,
                 (g.tag_id IN (SELECT tag_id FROM project_tags WHERE project_id = ?)) DESC,
                 (g.tag_id = ?) DESC,
                 count(DISTINCT s.trusted_source_id) DESC,
                 ifnull(min(ts.rank), 2147483647) ASC,
                 g.id ASC`;

/** A single result means there is nothing to choose, so none is offered. */
function rankCandidates(rows: Candidate[]): Candidate[] {
  // Same wording under two tags is one candidate: there is nothing to pick.
  const seen = new Set<string>();
  const distinct = rows.filter((row) => !seen.has(row.translation) && seen.add(row.translation));

  return distinct.length > 1 ? distinct : [];
}

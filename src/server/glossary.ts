import type { Db } from '../db/open.ts';
import { sourceHash } from '../glossary/key.ts';
import { askPartsOfSpeech, isKnownPos, type PosAskOptions } from '../glossary/aiPos.ts';
import { KEEP_TERM_SQL, storedTerm, termSource } from '../glossary/termCase.ts';
import { affixes } from '../text/whitespace.ts';
import { badRequest, inBatches, notFound } from './errors.ts';
import { defaultTagId } from './sources.ts';

export { POS_VALUES, isKnownPos } from '../glossary/aiPos.ts';

/** Where a Sözlük row (`pos IS NOT NULL`) came from; stored in `glossary_entries.provenance`. */
export type Provenance = 'wporg' | 'termbank' | 'project' | 'manual';
export const PROVENANCES: readonly Provenance[] = ['wporg', 'termbank', 'project', 'manual'];

/**
 * A row's provenance as the screens show and filter it. A Sözlük row written by
 * a path that does not set the column (the official import) reads as `wporg`
 * when official and `manual` otherwise, the same rule migration 23 backfilled by.
 */
const PROVENANCE_SQL = `CASE WHEN g.pos IS NULL THEN NULL
       ELSE COALESCE(g.provenance, CASE WHEN g.is_official = 1 THEN 'wporg' ELSE 'manual' END) END`;

export interface GlossaryRow {
  id: number;
  sourceText: string;
  sourcePlural: string | null;
  msgctxt: string | null;
  pos: string | null;
  note: string | null;
  translation: string;
  translationPlural: string | null;
  origin: 'trusted' | 'owner';
  isOfficial?: number;
  tag: string;
  /** How many trusted sources carry this entry. */
  sources: number;
  /** How many contexts this translation has been seen under. */
  contexts: number;
  /** How many translations this string has under this tag, including this one. */
  readings: number;
  /** 1 when the owner switched this Terim Bankası row off; it stays listed but is never used. */
  ignored: number;
  /** Where a Sözlük row came from; null for Terim Bankası rows. */
  provenance: Provenance | null;
}

export interface GlossaryQuery {
  search?: string;
  tagId?: number;
  /** `memory` for translation memory, `term` for the terminology rows. */
  kind?: 'memory' | 'term';
  /** Specific part of speech (noun, verb, etc.) or 'memory' / 'term'. */
  pos?: string;
  /** Filter by origin: 'trusted' (locked) or 'owner' (custom/editable) */
  origin?: 'trusted' | 'owner';
  /** Only strings that have more than one translation under the same tag. */
  contested?: boolean;
  /** Match the query's casing exactly. Off by default. */
  caseSensitive?: boolean;
  /** Which column to search. Both, unless narrowed. */
  scope?: 'source' | 'translation';
  /** true: only ignored rows; false: only active ones. */
  ignored?: boolean;
  /** Sözlük rows by where they came from. */
  provenance?: Provenance;
  /** Listing order; the source text when absent. */
  sort?: 'tag' | 'sources';
  /** Direction of `sort`; ascending when absent. */
  descending?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * ORDER BY of a listing. The default walks `idx_glossary_list` and stops at
 * LIMIT; the two owner-chosen orders sort every row the filter matches (a few
 * milliseconds on this table, like the substring search). The source text
 * breaks ties, so paging is stable.
 */
function glossaryOrder(query: GlossaryQuery): string {
  const dir = query.descending ? 'DESC' : 'ASC';
  const rest = 'g.source_text, g.tag_id, g.pos, g.id';
  if (query.sort === 'tag') return `(SELECT name FROM tags n WHERE n.id = g.tag_id) ${dir}, ${rest}`;
  if (query.sort === 'sources') {
    return `(SELECT count(*) FROM glossary_entry_sources l WHERE l.entry_id = g.id) ${dir}, ${rest}`;
  }
  return rest;
}

export interface GlossaryPage {
  rows: GlossaryRow[];
  total: number;
}

/**
 * Search the glossary, one page at a time.
 *
 * Substring search cannot use an index, but a scan of this table is a few
 * milliseconds, so FTS5 is not pulled in. The page is chosen first and
 * decorated second: ordering needs a temp B-tree, so counts in the select list
 * of a single statement would be evaluated for every row it sorts.
 */
export function searchGlossary(db: Db, query: GlossaryQuery = {}): GlossaryPage {
  const { clause, params } = glossaryClause(query);
  const order = glossaryOrder(query);

  const total = (
    db.prepare(`SELECT count(*) AS n FROM glossary_entries g ${clause}`).get(...params) as {
      n: number;
    }
  ).n;

  const rows = db
    .prepare(
      `WITH page AS (
         SELECT g.id
           FROM glossary_entries g
           ${clause}
          ORDER BY ${order}
          LIMIT ? OFFSET ?)
       SELECT g.id, g.source_text AS sourceText, g.source_plural AS sourcePlural, g.msgctxt,
              g.pos, g.note, g.translation, g.translation_plural AS translationPlural,
              g.origin, g.is_official AS isOfficial, g.ignored, ${PROVENANCE_SQL} AS provenance, t.name AS tag,
              (SELECT count(*) FROM glossary_entry_sources l WHERE l.entry_id = g.id) AS sources,
              (SELECT count(*) FROM glossary_entry_contexts c WHERE c.entry_id = g.id) AS contexts,
              (SELECT count(*) FROM glossary_entries o
                WHERE o.source_hash = g.source_hash AND o.tag_id = g.tag_id
                  AND (o.pos IS NULL) = (g.pos IS NULL)) AS readings
         FROM page
         JOIN glossary_entries g ON g.id = page.id
         JOIN tags t ON t.id = g.tag_id
        ORDER BY ${order}`,
    )
    .all(...params, query.limit ?? 100, query.offset ?? 0) as GlossaryRow[];

  return { rows, total };
}

/** The WHERE clause (and its parameters) a listing query stands for. */
export function glossaryClause(query: GlossaryQuery): { clause: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];

  if (query.search) {
    // `instr` over a folded copy rather than `LIKE`, whose folding is ASCII only.
    // The fold follows the column's language (owner decision): `fold` for the
    // English source, `fold_tr` for the Turkish translation, and the needle is
    // folded with the same function as the column it is compared to.
    const columns = foldedColumns(query.scope);
    where.push(matchFolded(columns, query.caseSensitive));
    for (const _ of columns) params.push(query.search);
  }
  if (query.tagId !== undefined) {
    where.push('g.tag_id = ?');
    params.push(query.tagId);
  }
  if (query.pos) {
    if (query.pos === 'memory') {
      where.push('g.pos IS NULL');
    } else if (query.pos === 'term') {
      where.push('g.pos IS NOT NULL');
    } else {
      where.push('g.pos = ?');
      params.push(query.pos);
    }
  } else if (query.kind === 'memory') {
    where.push('g.pos IS NULL');
  } else if (query.kind === 'term') {
    where.push('g.pos IS NOT NULL');
  }

  if (query.origin === 'trusted') {
    where.push(
      "(g.origin = 'trusted' OR g.is_official = 1 OR (SELECT count(*) FROM glossary_entry_sources l WHERE l.entry_id = g.id) > 0)",
    );
  } else if (query.origin === 'owner') {
    where.push(
      "g.origin = 'owner' AND g.is_official = 0 AND (SELECT count(*) FROM glossary_entry_sources l WHERE l.entry_id = g.id) = 0",
    );
  }
  if (query.ignored !== undefined) {
    where.push('g.ignored = ?');
    params.push(query.ignored ? 1 : 0);
  }
  if (query.provenance) {
    where.push(`${PROVENANCE_SQL} = ?`);
    params.push(query.provenance);
  }
  if (query.contested) {
    // Two translations of one string are two entries, so disagreement is a
    // property of the rows rather than of the links.
    where.push(
      `g.pos IS NULL AND (SELECT count(*) FROM glossary_entries o
         WHERE o.source_hash = g.source_hash AND o.tag_id = g.tag_id AND o.pos IS NULL) > 1`,
    );
  }

  return { clause: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '', params };
}

/** The columns a query looks in; narrowing keeps `Save` out of the Turkish column. */
export const searchColumns = (
  source: string,
  translation: string,
  scope?: 'source' | 'translation',
): string[] =>
  scope === 'source' ? [source] : scope === 'translation' ? [translation] : [source, translation];

/**
 * A substring test over those columns, case-folded unless the owner asked
 * otherwise. Sensitive search is plain `instr`, a byte comparison.
 */
export const match = (columns: readonly string[], sensitive?: boolean): string =>
  `(${columns
    .map((column) => (sensitive ? `instr(${column}, ?) > 0` : `instr(fold(${column}), fold(?)) > 0`))
    .join(' OR ')})`;

/** The columns of a glossary search with the fold that suits their language. */
const foldedColumns = (scope?: 'source' | 'translation'): { column: string; fn: 'fold' | 'fold_tr' }[] => {
  const source = { column: 'g.source_text', fn: 'fold' as const };
  const translation = { column: 'g.translation', fn: 'fold_tr' as const };
  return scope === 'source' ? [source] : scope === 'translation' ? [translation] : [source, translation];
};

/** Like `match`, but each column is folded (and its needle with it) by its own function. */
const matchFolded = (
  columns: readonly { column: string; fn: 'fold' | 'fold_tr' }[],
  sensitive?: boolean,
): string =>
  `(${columns
    .map(({ column, fn }) => (sensitive ? `instr(${column}, ?) > 0` : `instr(${fn}(${column}), ${fn}(?)) > 0`))
    .join(' OR ')})`;

export interface EntrySource {
  label: string | null;
  projectPath: string;
  rank: number;
  translation: string;
}

/** Where this translation has been seen. Informational: matching never reads it. */
export function entryContexts(db: Db, entryId: number): string[] {
  return db
    .prepare(`SELECT msgctxt FROM glossary_entry_contexts WHERE entry_id = ? ORDER BY msgctxt`)
    .all(entryId)
    .map((row) => (row as { msgctxt: string }).msgctxt);
}

/** Which sources vouch for an entry. They all vouch for its exact wording. */
export function entrySources(db: Db, entryId: number): EntrySource[] {
  return db
    .prepare(
      `SELECT s.label, s.project_path AS projectPath, s.rank, l.translation
         FROM glossary_entry_sources l
         JOIN trusted_sources s ON s.id = l.trusted_source_id
        WHERE l.entry_id = ?
        ORDER BY s.rank, s.id`,
    )
    .all(entryId) as EntrySource[];
}

export function listTags(db: Db): { id: number; name: string; entries: number }[] {
  return db
    .prepare(
      `SELECT t.id, t.name, count(g.id) AS entries
         FROM tags t LEFT JOIN glossary_entries g ON g.tag_id = t.id
        GROUP BY t.id ORDER BY t.name`,
    )
    .all() as { id: number; name: string; entries: number }[];
}

const ENTRY_SELECT = `
  SELECT g.id, g.source_text AS sourceText, g.source_plural AS sourcePlural, g.msgctxt,
         g.pos, g.note, g.translation, g.translation_plural AS translationPlural,
         g.origin, g.is_official AS isOfficial, g.ignored, ${PROVENANCE_SQL} AS provenance, t.name AS tag,
         (SELECT count(*) FROM glossary_entry_sources l WHERE l.entry_id = g.id) AS sources,
         (SELECT count(*) FROM glossary_entry_contexts c WHERE c.entry_id = g.id) AS contexts,
         (SELECT count(*) FROM glossary_entries o
           WHERE o.source_hash = g.source_hash AND o.tag_id = g.tag_id
             AND (o.pos IS NULL) = (g.pos IS NULL)) AS readings
    FROM glossary_entries g JOIN tags t ON t.id = g.tag_id
   WHERE g.id = ?`;

export interface EntryUpdate {
  entry: GlossaryRow;
  /**
   * True when the source's own wording will reappear beside this one on the next
   * update, as a second reading. The owner's entry ranks above it.
   */
  sourceWordingReturns: boolean;
}

/**
 * Change an entry's translation, which also makes it the owner's. It has to be:
 * the translation is part of the key, so an edited entry matches no source's
 * wording and the sweep would delete it as unvouched.
 *
 * @param translationPlural left out to keep whatever is stored; both halves are
 * part of the key, so changing either can collide with an existing entry.
 * @param sourcePlural left out to keep whatever is stored; `''` removes it. A
 * plural source needs a plural translation and the other way round.
 */
export function updateEntry(
  db: Db,
  entryId: number,
  translation: string,
  translationPlural?: string | null,
  note?: string | null,
  pos?: string | null,
  sourceText?: string,
  sourcePlural?: string | null,
): EntryUpdate {
  const before = db
    .prepare(
      `SELECT origin, sources, sourceText, sourcePlural, translationPlural, pos
         FROM (${ENTRY_SELECT.trim()})`,
    )
    .get(entryId) as
    | {
        origin: string;
        sources: number;
        sourceText: string;
        sourcePlural: string | null;
        translationPlural: string | null;
        pos: string | null;
      }
    | undefined;
  if (!before) throw notFound(`No glossary entry with id ${entryId}.`);

  const trimmedTranslation = affixes(translation ?? '').core;
  if (!trimmedTranslation) throw badRequest('Çeviri boş olamaz.');

  const trimmedSource = sourceText !== undefined ? affixes(sourceText).core : before.sourceText;
  if (!trimmedSource) throw badRequest('Kaynak metin boş olamaz.');

  const finalSourcePlural =
    sourcePlural === undefined ? before.sourcePlural : affixes(sourcePlural ?? '').core || null;
  const finalTranslationPlural =
    translationPlural === undefined
      ? before.translationPlural
      : affixes(translationPlural ?? '').core || null;
  // Sözlük rows only: Terim Bankası rows are imported as the trusted projects have them.
  if ((pos === undefined ? before.pos : pos || null) !== null) {
    if (finalSourcePlural && !finalTranslationPlural) {
      throw badRequest('Çoğul kaynak için çoğul çeviri de gerekir.');
    }
    if (finalTranslationPlural && !finalSourcePlural) {
      throw badRequest('Çoğul çeviri için kaynağın çoğul biçimi de gerekir.');
    }
  }
  if (pos && pos !== before.pos && !isKnownPos(pos)) {
    throw badRequest(`Geçersiz kelime türü: ${pos}`);
  }
  const isTerm = (pos === undefined ? before.pos : pos || null) !== null;
  const stored = isTerm
    ? storedTerm(
        db,
        {
          source: trimmedSource,
          sourcePlural: finalSourcePlural,
          translation: trimmedTranslation,
          translationPlural: finalTranslationPlural,
        },
        true,
      )
    : {
        hash: sourceHash(trimmedSource, finalSourcePlural ?? undefined),
        source: trimmedSource,
        sourcePlural: finalSourcePlural,
        translation: trimmedTranslation,
        translationPlural: finalTranslationPlural,
      };

  try {
    db.prepare(
      `UPDATE glossary_entries
          SET translation = ?,
              translation_plural = ?,
              source_plural = ?,
              note = CASE WHEN ? THEN ? ELSE note END,
              pos = CASE WHEN ? THEN ? ELSE pos END,
              source_text = ?,
              source_hash = ?,
              origin = 'owner', updated_at = datetime('now')
        WHERE id = ?`,
    ).run(
      stored.translation,
      stored.translationPlural,
      stored.sourcePlural,
      note === undefined ? 0 : 1,
      note === undefined ? null : (note || null),
      pos === undefined ? 0 : 1,
      pos === undefined ? null : (pos || null),
      stored.source,
      stored.hash,
      entryId,
    );
  } catch (problem) {
    // The key holds source and translation, so this wording is already an entry.
    if (problem instanceof Error && problem.message.includes('UNIQUE')) {
      throw badRequest(`Bu kaynak için "${translation}" çevirisi sözlükte zaten var.`);
    }
    throw problem;
  }

  const entry = db.prepare(ENTRY_SELECT).get(entryId) as GlossaryRow;
  return { entry, sourceWordingReturns: before.origin === 'trusted' && before.sources > 0 };
}

/** A translation-memory entry the owner writes themselves. */
export interface NewEntry {
  sourceText: string;
  sourcePlural?: string;
  translation: string;
  translationPlural?: string;
  tagId?: number;
  pos?: string;
  note?: string;
}

/**
 * Add an entry of the owner's own, as translation memory under one tag.
 *
 * Stored the way a sync stores one — the words without their surrounding
 * whitespace — so a hand-written entry and a fetched one match the same strings.
 * `msgctxt` is not part of the key and is not asked for.
 */
export function createEntry(db: Db, input: NewEntry): GlossaryRow {
  const source = affixes(input.sourceText).core;
  const sourcePlural = input.sourcePlural ? affixes(input.sourcePlural).core : undefined;
  const translation = affixes(input.translation).core;
  const translationPlural = input.translationPlural
    ? affixes(input.translationPlural).core
    : undefined;

  if (!source) throw badRequest('Kaynak metin boş olamaz.');
  if (!translation) throw badRequest('Çeviri boş olamaz.');
  if (translationPlural && !sourcePlural) {
    throw badRequest('Çoğul çeviri için kaynağın çoğul biçimi de gerekir.');
  }
  // Both halves or neither: an entry with a plural source and no plural
  // translation fills a unit's singular and leaves its plural empty, which the
  // checks then refuse on every string it matches.
  if (sourcePlural && !translationPlural) {
    throw badRequest('Çoğul kaynak için çoğul çeviri de gerekir.');
  }

  const tagId = input.tagId ? input.tagId : defaultTagId(db);
  const pos = input.pos?.trim() || null;
  if (pos && !isKnownPos(pos)) throw badRequest(`Geçersiz kelime türü: ${pos}`);
  const note = input.note?.trim() || null;
  const stored = pos
    ? storedTerm(db, { source, sourcePlural, translation, translationPlural }, true)
    : {
        hash: sourceHash(source, sourcePlural),
        source,
        sourcePlural: sourcePlural ?? null,
        translation,
        translationPlural: translationPlural ?? null,
      };

  try {
    const written = db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, source_plural, msgctxt, tag_id,
            translation, translation_plural, pos, note, origin, is_official, provenance)
         VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 'owner', 0, ?)`,
      )
      .run(
        stored.hash,
        stored.source,
        stored.sourcePlural,
        tagId,
        stored.translation,
        stored.translationPlural,
        pos,
        note,
        // Only Sözlük rows (pos set) carry a provenance; this is the typed-by-hand path.
        pos ? 'manual' : null,
      );
    return db.prepare(ENTRY_SELECT).get(written.lastInsertRowid) as GlossaryRow;
  } catch (problem) {
    if (problem instanceof Error && problem.message.includes('UNIQUE')) {
      // Sözlük rows are unique whatever the tag; Terim Bankası rows per tag.
      throw badRequest(
        pos
          ? `Bu kaynak için "${translation}" çevirisi sözlükte zaten var.`
          : `Bu kaynak için "${translation}" çevirisi bu etikette zaten var.`,
      );
    }
    throw problem;
  }
}

/**
 * Whether an entry is the owner's own to remove.
 *
 * Terms in the glossary (pos IS NOT NULL) can always be deleted and edited.
 * For translation memory (pos IS NULL), only entries the owner added directly
 * can be deleted; entries carrying links to trusted sources must be removed
 * by removing the source instead.
 */
export const isOwnEntry = (entry: GlossaryRow): boolean => {
  if (entry.pos === null) {
    return entry.origin === 'owner' && entry.sources === 0;
  }
  return true;
};

/**
 * Remove one entry.
 *
 * For translation memory, an entry that came from upstream is refused.
 * For terms, all entries can be removed freely.
 */
export function deleteEntry(db: Db, entryId: number): { removed: number } {
  const entry = db.prepare(ENTRY_SELECT).get(entryId) as GlossaryRow | undefined;
  if (!entry) throw notFound(`No glossary entry with id ${entryId}.`);

  if (!isOwnEntry(entry)) {
    throw badRequest(
      'Bu girdiyi güvenilir bir kaynak taşıyor. Silinemez; kalıcı olarak çıkarmak için kaynağı listeden çıkarın.',
    );
  }

  db.prepare(`DELETE FROM glossary_entries WHERE id = ?`).run(entryId);
  return { removed: entryId };
}

/**
 * Delete multiple glossary terms in bulk. Only affects terms (pos IS NOT NULL):
 * Terim Bankası rows are never deleted, only ignored.
 */
export function deleteEntries(db: Db, entryIds: number[]): { removed: number } {
  if (entryIds.length === 0) return { removed: 0 };
  const placeholders = entryIds.map(() => '?').join(',');
  const result = db
    .prepare(`DELETE FROM glossary_entries WHERE id IN (${placeholders}) AND pos IS NOT NULL`)
    .run(...entryIds);
  return { removed: result.changes };
}

/** The rows a bulk action applies to: picked ids, or everything a filter selects. */
export type EntryTarget = { ids: readonly number[] } | { filter: GlossaryQuery };

/**
 * The ids of a target, restricted to one store. A filter is resolved on the
 * server (the panel never sends a client-side id list for "select all in the
 * filter"), so it sees rows the page never loaded.
 */
export function entryIdsFor(db: Db, target: EntryTarget, kind: 'memory' | 'term'): number[] {
  if ('ids' in target) return [...target.ids];
  // Paging and the kind in the filter are not the owner's to choose here.
  const { limit: _limit, offset: _offset, pos: _pos, ...rest } = target.filter;
  const { clause, params } = glossaryClause({ ...rest, kind });
  return (
    db.prepare(`SELECT g.id FROM glossary_entries g ${clause}`).all(...params) as { id: number }[]
  ).map((row) => row.id);
}

/**
 * Mark Terim Bankası rows (pos IS NULL) as ignored, or switch them back on.
 * Rows are never deleted; an ignored row stays listed but is excluded from
 * filling, candidates and prompt terminology. Returns how many rows changed.
 */
export function setIgnored(db: Db, entryIds: readonly number[], ignored: boolean): { changed: number } {
  const flag = ignored ? 1 : 0;
  return {
    changed: db.transaction(() =>
      inBatches(entryIds).reduce(
        (sum, slice) =>
          sum +
          db
            .prepare(
              `UPDATE glossary_entries SET ignored = ?
                WHERE id IN (${slice.map(() => '?').join(',')}) AND pos IS NULL AND ignored <> ?`,
            )
            .run(flag, ...slice, flag).changes,
        0,
      ),
    )(),
  };
}

/**
 * Change the part of speech of Sözlük rows in bulk. The part of speech is not
 * part of a row's identity, so nothing can collide and nothing is skipped.
 */
export function setPosBulk(
  db: Db,
  entryIds: readonly number[],
  pos: string,
): { changed: number; skipped: number } {
  if (!isKnownPos(pos)) throw badRequest(`Geçersiz kelime türü: ${pos}`);
  return db.transaction(() => {
    let candidates = 0;
    let changed = 0;
    for (const slice of inBatches(entryIds)) {
      const marks = slice.map(() => '?').join(',');
      candidates += (
        db
          .prepare(`SELECT count(*) AS n FROM glossary_entries WHERE id IN (${marks}) AND pos IS NOT NULL AND pos <> ?`)
          .get(...slice, pos) as { n: number }
      ).n;
      changed += db
        .prepare(
          `UPDATE glossary_entries SET pos = ?, updated_at = datetime('now')
            WHERE id IN (${marks}) AND pos IS NOT NULL AND pos <> ?`,
        )
        .run(pos, ...slice, pos).changes;
    }
    return { changed, skipped: candidates - changed };
  })();
}

const COMMON_ACTION_VERBS = new Set([
  'add', 'apply', 'activate', 'attach', 'authorize', 'back', 'backup', 'block',
  'calculate', 'cancel', 'change', 'check', 'choose', 'clean', 'clear',
  'close', 'collapse', 'complete', 'confirm', 'configure', 'connect', 'continue',
  'convert', 'copy', 'create', 'customize', 'deactivate', 'delete', 'deploy',
  'disable', 'disconnect', 'dismiss', 'download', 'duplicate', 'edit', 'empty',
  'enable', 'enter', 'erase', 'execute', 'expand', 'export', 'extract',
  'fetch', 'filter', 'find', 'fix', 'generate', 'get', 'go', 'grant',
  'hide', 'ignore', 'import', 'insert', 'install', 'invite', 'join', 'leave',
  'link', 'load', 'lock', 'log', 'login', 'logout', 'manage', 'merge',
  'modify', 'move', 'mute', 'navigate', 'notify', 'open', 'optimize',
  'parse', 'paste', 'pause', 'play', 'preview', 'print', 'process', 'publish',
  'purge', 'rebuild', 'recalculate', 'redirect', 'refresh', 'register',
  'reject', 'reload', 'remove', 'rename', 'reorder', 'repair', 'replace',
  'reply', 'resend', 'reset', 'resolve', 'restart', 'restore', 'retry',
  'return', 'revoke', 'run', 'save', 'scan', 'schedule', 'search', 'select',
  'send', 'set', 'share', 'show', 'sign', 'skip', 'sort', 'start', 'stop',
  'submit', 'subscribe', 'switch', 'sync', 'test', 'toggle', 'track',
  'translate', 'trigger', 'truncate', 'undo', 'uninstall', 'unlink', 'unlock',
  'update', 'upgrade', 'upload', 'validate', 'verify', 'view', 'warn',
]);

const COMMON_ADJECTIVES = new Set([
  'active', 'inactive', 'available', 'unavailable', 'enabled', 'disabled',
  'visible', 'hidden', 'required', 'optional', 'default', 'custom',
  'automatic', 'manual', 'current', 'previous', 'next', 'first', 'last',
  'new', 'old', 'valid', 'invalid', 'public', 'private', 'primary',
  'secondary', 'successful', 'failed', 'pending', 'complete', 'incomplete',
  'ready', 'global', 'local', 'external', 'internal', 'responsive',
  'simple', 'advanced', 'correct', 'incorrect', 'empty', 'full',
]);

/**
 * Heuristically infer part of speech for a source text and translation pair.
 */
export function inferPos(
  db: Db | undefined,
  sourceText: string,
  translation: string,
): string {
  const source = affixes(sourceText).core;
  const tr = affixes(translation).core;
  if (!source) return 'noun';

  // 1. If the dictionary already has the term, in any casing, reuse its pos
  if (db) {
    const existing = db
      .prepare(
        `SELECT pos FROM glossary_entries
          WHERE source_text = ? AND pos IS NOT NULL
          ORDER BY id LIMIT 1`,
      )
      .get(termSource(source)) as { pos: string } | undefined;
    if (existing?.pos) return existing.pos;
  }

  // 2. Abbreviation (URL, ID, API, SEO, SSL, etc.)
  if (/^[A-Z0-9]{2,5}$/.test(source)) {
    return 'abbreviation';
  }

  const words = source.split(/\s+/).filter(Boolean);

  // 3. Expressions: long text, punctuation, or format specifiers
  if (
    words.length >= 4 ||
    /[.?!:]$/.test(source) ||
    /%[0-9$]*[sdf]|{[^}]+}|###[a-zA-Z0-9_]+###/.test(source)
  ) {
    return 'expression';
  }

  // 4. Turkish translation ends with -mek or -mak
  if (/m[ea]k$/i.test(tr) && words.length <= 2) {
    return 'verb';
  }

  const firstLower = words[0]?.toLowerCase() ?? '';

  // 5. English action verbs
  if (COMMON_ACTION_VERBS.has(firstLower) && words.length <= 3) {
    return 'verb';
  }

  // 6. Common adjectives
  if (words.length === 1) {
    if (COMMON_ADJECTIVES.has(firstLower)) return 'adjective';
    if (
      /(able|ible|less|ous|ful)$/i.test(firstLower) &&
      !/(table|cable|title)$/i.test(firstLower)
    ) {
      return 'adjective';
    }
  }

  // 7. Expressions for 3+ words that are not action verbs
  if (words.length >= 3) {
    return 'expression';
  }

  // 8. Default to noun
  return 'noun';
}

export interface CopyResult {
  added: number;
  skipped: number;
  entries: { id: number; sourceText: string; pos: string; added: boolean }[];
}

interface MemoryRow {
  sourceText: string;
  sourcePlural: string | null;
  translation: string;
  translationPlural: string | null;
  note: string | null;
}

const selectMemoryRows = (db: Db, ids: readonly number[]): { id: number; row: MemoryRow | undefined }[] => {
  const select = db.prepare(
    `SELECT source_text AS sourceText,
            source_plural AS sourcePlural, translation, translation_plural AS translationPlural,
            note
       FROM glossary_entries
      WHERE id = ? AND pos IS NULL`,
  );
  return ids.map((id) => ({ id, row: select.get(id) as MemoryRow | undefined }));
};

/** Write the picked Terim Bankası rows into Sözlük, never overriding an existing term. */
function writeCopies(
  db: Db,
  picked: readonly { id: number; row: MemoryRow | undefined }[],
  posFor: (row: MemoryRow, index: number) => string,
): CopyResult {
  const targetTagId = defaultTagId(db);
  const insert = db.prepare(
    `INSERT INTO glossary_entries
       (source_hash, source_text, source_plural, msgctxt, tag_id,
        translation, translation_plural, pos, note, origin, is_official, provenance)
     VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 'owner', 0, 'termbank')
     ${KEEP_TERM_SQL}`,
  );

  return db.transaction(() => {
    let added = 0;
    let skipped = 0;
    const entries: CopyResult['entries'] = [];

    picked.forEach(({ id, row }, index) => {
      if (!row) {
        skipped += 1;
        return;
      }
      const itemPos = posFor(row, index);
      const stored = storedTerm(db, { source: row.sourceText, ...row });
      const result = insert.run(
        stored.hash,
        stored.source,
        stored.sourcePlural,
        targetTagId,
        stored.translation,
        stored.translationPlural,
        itemPos,
        row.note,
      );
      if (result.changes > 0) added += 1;
      else skipped += 1;
      entries.push({ id, sourceText: row.sourceText, pos: itemPos, added: result.changes > 0 });
    });
    return { added, skipped, entries };
  })();
}

/**
 * Copy Terim Bankası rows into Sözlük without overriding existing terms. The
 * rows are written with provenance `termbank`.
 *
 * `pos` is a fixed part of speech, or `auto` for the rule-based heuristic
 * (`inferPos`, not an AI answer). For an AI answer use `copyMemoryToTermsAi`.
 */
export function copyMemoryToTerms(db: Db, memoryEntryIds: number[], pos?: string): CopyResult {
  if (memoryEntryIds.length === 0) return { added: 0, skipped: 0, entries: [] };
  if (pos !== undefined && pos !== 'auto' && !isKnownPos(pos.trim())) {
    throw badRequest(`Geçersiz kelime türü: ${pos}`);
  }
  const fixedPos = pos && pos !== 'auto' ? pos.trim() : null;
  return writeCopies(db, selectMemoryRows(db, memoryEntryIds), (row) =>
    fixedPos ?? inferPos(db, row.sourceText, row.translation),
  );
}

/**
 * Like `copyMemoryToTerms`, but the part of speech of every row comes from the
 * chosen AI tool, asked once per batch with the whole {source, translation}
 * pair. An invalid or missing answer, or an unreachable tool, fails the request
 * (logged under category `glossary`) and nothing is written; the heuristic is
 * never a fallback.
 */
export async function copyMemoryToTermsAi(
  db: Db,
  memoryEntryIds: number[],
  options: PosAskOptions = {},
): Promise<CopyResult> {
  if (memoryEntryIds.length === 0) return { added: 0, skipped: 0, entries: [] };
  const picked = selectMemoryRows(db, memoryEntryIds);
  const present = picked.filter((entry) => entry.row);
  const answers = await askPartsOfSpeech(
    db,
    present.map(({ row }) => ({
      source: row!.sourceText,
      sourcePlural: row!.sourcePlural,
      translation: row!.translation,
      translationPlural: row!.translationPlural,
    })),
    options,
  );
  const byRow = new Map<MemoryRow, string>(present.map(({ row }, at) => [row!, answers[at]!]));
  return writeCopies(db, picked, (row) => byRow.get(row)!);
}

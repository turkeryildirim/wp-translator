import type Database from 'better-sqlite3';
import type { Db } from '../db/open.ts';
import {
  carryVariant,
  sentenceStart,
  placeholdersOf,
  sourceHash,
  sourceSkeletonHash,
  sourceVariantHash,
  variantText,
} from './key.ts';
import { termSource } from './termCase.ts';
import { affixes, reapply } from '../text/whitespace.ts';
import { defaultTagId } from '../server/sources.ts';
import { checkTranslation } from '../quality/check.ts';

export interface MatchResult {
  /** Filled from the glossary and complete. */
  filled: number;
  /** Of those, how many had another translation on offer. */
  alternatives: number;
  /** No glossary entry; these go to the AI. */
  unmatched: number;
}

/**
 * Which store fills: `sozluk` (the owner's glossary, `pos IS NOT NULL`),
 * `termbank` (the trusted-project store, `pos IS NULL`) or `all`, Sözlük first.
 */
export type GlossaryFrom = 'all' | 'sozluk' | 'termbank';
export const GLOSSARY_FROM: readonly GlossaryFrom[] = ['all', 'sozluk', 'termbank'];

export interface ApplyGlossaryOptions {
  /** Narrows it to these units; without it, untranslated ones. */
  ids?: readonly number[] | undefined;
  /** Target state: 'review' (bekleyen) or 'ok' (onaylanan). Default: 'ok'. */
  state?: 'ok' | 'review' | undefined;
  /**
   * If true, allows matching glossary entries across any tag in the glossary,
   * prioritizing project tags, base tag, and trusted sources.
   */
  fallbackAnyTag?: boolean | undefined;
  /** Restrict the fill to one store. Default `all`. */
  from?: GlossaryFrom | undefined;
}

export interface Candidate {
  entryId: number;
  translation: string;
  translationPlural: string | null;
  /** The entry's own source, which a variant match needs to see what edge marks it had. */
  sourceText: string;
  sourcePlural: string | null;
  /** Set (0 or 1) by the Sözlük queries: the row is the owner's, not purely official. */
  own?: number;
}

/**
 * A Sözlük row that is the owner's own, as opposed to purely official
 * (`is_official = 1` with provenance `wporg`, or none recorded).
 */
export const OWN_ROW_SQL = `(is_official = 0 OR ifnull(provenance, 'wporg') <> 'wporg')`;

/** What one row would write into a unit: its translation re-edged and re-cased. */
export interface VariantReading {
  entryId: number;
  translation: string;
  translationPlural: string | null;
}

/**
 * Whether variant rows agree, judged on what they would write (`carryVariant`),
 * so `image → görsel` and `Image → Görsel` are one reading for `IMAGE`.
 * `readings` are the distinct results in row order; `agreed` is the only one, or,
 * when Sözlük rows differ, the only one among the owner's own rows.
 */
export function agreeVariants(
  rows: readonly Candidate[],
  core: string,
  pluralCore: string | null,
): { readings: VariantReading[]; agreed: VariantReading | null } {
  // Sözlük rows (the ones that carry `own`) read as interface texts.
  const carry = (row: Candidate, unit: string, source: string, translation: string): string => {
    const text = carryVariant(unit, affixes(source).core, translation);
    return row.own === undefined ? text : sentenceStart(unit, text);
  };
  const carried = rows.map((row) => ({
    own: row.own === 1,
    raw: `${row.translation}\u001f${row.translationPlural ?? ''}`,
    reading: {
      entryId: row.entryId,
      translation: carry(row, core, row.sourceText, row.translation),
      translationPlural:
        pluralCore === null || row.translationPlural === null
          ? null
          : row.sourcePlural === null
            ? row.translationPlural
            : carry(row, pluralCore, row.sourcePlural, row.translationPlural),
    },
  }));
  const readings = distinct(carried.map((row) => row.reading));
  // Rows also agree when they store the very same translation, even if carrying it
  // from differently cased sources gives two spellings.
  const only = (group: typeof carried): VariantReading | null =>
    distinct(group.map((row) => row.reading)).length === 1 || new Set(group.map((row) => row.raw)).size === 1
      ? group[0]!.reading
      : null;
  const agreed = only(carried) ?? only(carried.filter((row) => row.own));
  return { readings, agreed };
}

/**
 * Whether a Sözlük row can serve a unit: a plural unit needs both plural halves,
 * a singular one takes any row (a term is one row, with or without a plural).
 */
export const termFits = (row: Candidate, pluralCore: string | null): boolean =>
  pluralCore === null ||
  (row.sourcePlural !== null &&
    row.translationPlural !== null &&
    variantText(row.sourcePlural) === variantText(pluralCore));

/**
 * The one Sözlük lookup, for fills and for judging (owner rule: case and edge
 * marks are not part of a term, so `SEARCH...` is the term `search`). Every
 * distinct wording comes out as the unit would be written. `agreed` is the one to
 * use; without it, and with several `readings`, the model decides.
 */
export function sozlukLookup(db: Db): (core: string, pluralCore: string | null) => ReturnType<typeof agreeVariants> {
  const rowsWhere = (condition: string): Database.Statement<unknown[], Candidate> =>
    db.prepare(
      `SELECT id AS entryId, translation, translation_plural AS translationPlural,
              source_text AS sourceText, source_plural AS sourcePlural, ${OWN_ROW_SQL} AS own
         FROM glossary_entries
        WHERE ${condition} = ? AND pos IS NOT NULL AND ignored = 0
        ORDER BY own DESC, id ASC`,
    );
  // Every spelling of a term shares the variant key; only a source made of
  // nothing but marks (`&mdash;`) has none.
  const byVariant = rowsWhere('source_variant_hash(source_text, NULL)');
  const bySource = rowsWhere('source_text');

  return (core, pluralCore) => {
    const key = sourceVariantHash(core, null);
    const found = (key === null ? bySource.all(termSource(core)) : byVariant.all(key)).filter((row) =>
      termFits(row, pluralCore),
    );
    // The key is a little wider than the stored form (`.net` and `net` share it).
    const same = found.filter((row) => termSource(row.sourceText) === termSource(core));
    const rows = same.length > 0 ? same : found;
    return rows.length === 0 ? { readings: [], agreed: null } : agreeVariants(rows, core, pluralCore);
  };
}

/**
 * Fill a project's units, Sözlük first and Terim Bankası second (owner spec; this
 * replaces the older rule that terminology rows never fill).
 *
 * 1. Sözlük (`pos IS NOT NULL`), whatever the project's tags (Sözlük has none),
 *    compared without case and edge marks (`sozlukLookup`). A term with several
 *    translations is left for AI memory and the model, which can read the
 *    context; Terim Bankası does not fill it either (owner rule, all screens).
 *    A plural unit is filled only by a row that has the plural source and
 *    plural translation; otherwise Sözlük gives nothing and Terim Bankası is tried.
 * 2. Only when Sözlük gives nothing: Terim Bankası (`pos IS NULL`, `ignored = 0`
 *    rows only, within the project's tags), exact first, then the same guarded
 *    variant, ignoring `msgctxt`; several translations fill the best-supported
 *    one and the rest are offered as candidates.
 *
 * `from` restricts the fill to one store. The unit's `provenance` stays
 * `glossary` for both (the schema's CHECK does not distinguish them); the
 * filling entry is in `glossary_entry_id`.
 *
 * @param optionsOrIds narrows it to these units or options; without it, every untranslated one.
 */
export function applyGlossary(
  db: Db,
  projectId: number,
  optionsOrIds?: readonly number[] | ApplyGlossaryOptions,
): MatchResult {
  const options: ApplyGlossaryOptions = !optionsOrIds
    ? {}
    : Array.isArray(optionsOrIds)
      ? { ids: optionsOrIds }
      : (optionsOrIds as ApplyGlossaryOptions);

  const ids = options.ids;
  const targetState = options.state ?? 'ok';
  const fallbackAnyTag = options.fallbackAnyTag ?? false;
  const from = options.from ?? 'all';
  const useSozluk = from !== 'termbank';

  const projectTagIds = db
    .prepare(`SELECT tag_id FROM project_tags WHERE project_id = ?`)
    .all(projectId)
    .map((row) => (row as { tag_id: number }).tag_id);

  const baseTagId = defaultTagId(db);

  const result: MatchResult = { filled: 0, alternatives: 0, unmatched: 0 };
  // Terim Bankası rows live under tags; without any tag to look in (and no
  // any-tag fallback) only Sözlük, which has no tags, can fill.
  const useTermbank = from !== 'sozluk' && (projectTagIds.length > 0 || fallbackAnyTag);
  if (!useSozluk && !useTermbank) {
    result.unmatched = ids ? ids.length : countUntranslated(db, projectId);
    return result;
  }
  if (ids && ids.length === 0) return result;

  const allowedTagIds = Array.from(new Set([...projectTagIds, baseTagId]));

  let candidatesFor: Database.Statement<unknown[], Candidate>;
  let variantsFor: Database.Statement<unknown[], Candidate>;
  let skeletonsFor: Database.Statement<unknown[], Candidate>;
  if (fallbackAnyTag) {
    const projectTagOrder =
      projectTagIds.length > 0
        ? `(e.tag_id IN (${projectTagIds.map(() => '?').join(', ')})) DESC,`
        : '';
    const query =
      `SELECT e.id AS entryId, e.translation, e.translation_plural AS translationPlural,
              e.source_text AS sourceText, e.source_plural AS sourcePlural
         FROM glossary_entries e
         LEFT JOIN glossary_entry_sources s ON s.entry_id = e.id
         LEFT JOIN trusted_sources t ON t.id = s.trusted_source_id
        WHERE LOOKUP = ? AND e.pos IS NULL AND e.ignored = 0
        GROUP BY e.id
        ORDER BY (e.origin = 'owner') DESC,
                 ${projectTagOrder}
                 (e.tag_id = ?) DESC,
                 count(DISTINCT s.trusted_source_id) DESC,
                 ifnull(min(t.rank), 2147483647) ASC,
                 e.id ASC`;
    candidatesFor = db.prepare(query.replace('LOOKUP', 'e.source_hash'));
    variantsFor = db.prepare(query.replace('LOOKUP', 'source_variant_hash(e.source_text, e.source_plural)'));
    skeletonsFor = db.prepare(query.replace('LOOKUP', 'source_skeleton_hash(e.source_text, e.source_plural)'));
  } else {
    const placeholders = allowedTagIds.map(() => '?').join(', ');
    const projectTagOrder =
      projectTagIds.length > 0
        ? `(e.tag_id IN (${projectTagIds.map(() => '?').join(', ')})) DESC,`
        : '';
    const query =
      `SELECT e.id AS entryId, e.translation, e.translation_plural AS translationPlural,
              e.source_text AS sourceText, e.source_plural AS sourcePlural
         FROM glossary_entries e
         LEFT JOIN glossary_entry_sources s ON s.entry_id = e.id
         LEFT JOIN trusted_sources t ON t.id = s.trusted_source_id
        WHERE LOOKUP = ? AND e.pos IS NULL AND e.ignored = 0 AND e.tag_id IN (${placeholders})
        GROUP BY e.id
        ORDER BY (e.origin = 'owner') DESC,
                 ${projectTagOrder}
                 (e.tag_id = ?) DESC,
                 count(DISTINCT s.trusted_source_id) DESC,
                 ifnull(min(t.rank), 2147483647) ASC,
                 e.id ASC`;
    candidatesFor = db.prepare(query.replace('LOOKUP', 'e.source_hash'));
    variantsFor = db.prepare(query.replace('LOOKUP', 'source_variant_hash(e.source_text, e.source_plural)'));
    skeletonsFor = db.prepare(query.replace('LOOKUP', 'source_skeleton_hash(e.source_text, e.source_plural)'));
  }

  // Sözlük: no tag condition.
  const sozluk = sozlukLookup(db);
  const sozlukColumns = `id AS entryId, translation, translation_plural AS translationPlural,
              source_text AS sourceText, source_plural AS sourcePlural, ${OWN_ROW_SQL} AS own`;
  const sozlukSkeleton = db.prepare(
    `SELECT ${sozlukColumns} FROM glossary_entries
      WHERE source_skeleton_hash(source_text, source_plural) = ? AND pos IS NOT NULL
      ORDER BY own DESC, id ASC`,
  ) as Database.Statement<unknown[], Candidate>;

  const getCandidates = (statement: Database.Statement<unknown[], Candidate>, hash: string): Candidate[] => {
    if (fallbackAnyTag) {
      return statement.all(hash, ...projectTagIds, baseTagId);
    }
    return statement.all(hash, ...allowedTagIds, ...projectTagIds, baseTagId);
  };

  let unitQuery = `SELECT id, msgid, msgid_plural AS msgidPlural FROM translation_units WHERE project_id = ?`;
  const unitParams: unknown[] = [projectId];
  if (ids && ids.length > 0) {
    unitQuery += ` AND id IN (${ids.map(() => '?').join(', ')}) AND state <> 'ok'`;
    unitParams.push(...ids);
  } else {
    unitQuery += ` AND state = 'untranslated'`;
  }
  const units = db.prepare(unitQuery);

  const fill = db.prepare(
    `UPDATE translation_units
        SET msgstr = @translation, msgstr_plural = @translationPlural,
            state = @state, provenance = 'glossary', glossary_entry_id = @entryId,
            -- The text is no longer the translate.wordpress.org submission.
            suggestion = NULL,
            blocked = @blocked, updated_at = datetime('now')
      WHERE id = @id`,
  );
  const qaOverrides = db.prepare(`SELECT rule FROM qa_exceptions WHERE unit_id = ?`);

  return db.transaction((): MatchResult => {
    for (const row of units.all(...unitParams) as UnitRow[]) {
      const shape = affixes(row.msgid);
      const pluralShape = row.msgidPlural === null ? null : affixes(row.msgidPlural);
      const hash = sourceHash(shape.core, pluralShape?.core);
      let candidates: Candidate[] = [];
      // Set when the wording is already carried to the unit's own edges and case.
      let variant: VariantReading | null = null;
      // Another wording was on offer although one reading was chosen.
      let outvoted = false;
      // Sözlük has several translations: the model decides.
      let skipped = false;
      // A skeleton fill writes the unit's own source; it is always a guess.
      let viaSkeleton = false;
      const skeletonHash = sourceSkeletonHash(row.msgid, row.msgidPlural);
      // A Terim Bankası variant is a guess about identity.
      let guessed = false;

      // The entries behind a chosen reading; only the id and the wording are used.
      const asCandidate = (reading: VariantReading): Candidate => ({ ...reading, sourceText: shape.core, sourcePlural: null });

      if (useSozluk) {
        const { readings, agreed } = sozluk(shape.core, pluralShape?.core ?? null);
        if (agreed) {
          variant = agreed;
          outvoted = readings.length > 1;
          candidates = [asCandidate(agreed)];
        } else {
          skipped = readings.length > 1;
        }
        if (!skipped && candidates.length === 0 && skeletonHash !== null) {
          const entry = skeletonEntry(sozlukSkeleton.all(skeletonHash), row.msgid);
          if (entry) {
            candidates = [entry];
            viaSkeleton = true;
          }
        }
      }

      if (!skipped && candidates.length === 0 && useTermbank) {
        candidates = distinct(getCandidates(candidatesFor, hash));
        if (candidates.length === 0) {
          const variantHash = sourceVariantHash(shape.core, pluralShape?.core);
          if (variantHash !== null) {
            const rows = getCandidates(variantsFor, variantHash);
            // A variant can fill only when all matching entries agree on wording.
            const { agreed } = agreeVariants(rows, shape.core, pluralShape?.core ?? null);
            if (agreed) {
              variant = agreed;
              guessed = true;
              candidates = [rows.find((candidate) => candidate.entryId === agreed.entryId)!];
            }
          }
        }
        if (candidates.length === 0 && skeletonHash !== null) {
          const entry = skeletonEntry(getCandidates(skeletonsFor, skeletonHash), row.msgid);
          if (entry) {
            candidates = [entry];
            viaSkeleton = true;
          }
        }
      }

      if (candidates.length === 0) {
        result.unmatched += 1;
        continue;
      }

      // The stored translation carries no shape; the unit's own goes back on.
      const best = candidates[0]!;
      // A variant reading already carries the unit's own edge punctuation and
      // case (`Save.`, `Settings:`, `Loading...`).
      const appliedTranslation = viaSkeleton
        ? row.msgid
        : reapply(variant ? variant.translation : best.translation, shape);
      const plural = variant ? variant.translationPlural : best.translationPlural;
      const appliedPlural =
        viaSkeleton || plural === null || pluralShape === null ? plural : reapply(plural, pluralShape);

      const failures = checkTranslation({
        ordinal: 0,
        msgid: row.msgid,
        ...(row.msgidPlural ? { msgidPlural: row.msgidPlural } : {}),
        msgstr: appliedTranslation,
        ...(appliedPlural ? { msgstrPlural: appliedPlural } : {}),
      });

      let blocked = 0;
      if (failures.length > 0) {
        const overridden = new Set(
          (qaOverrides.all(row.id) as { rule: string }[]).map((r) => r.rule),
        );
        blocked = failures.some((f) => !overridden.has(f.rule)) ? 1 : 0;
      }

      fill.run({
        id: row.id,
        entryId: best.entryId,
        translation: appliedTranslation,
        translationPlural: appliedPlural,
        // A guess waits for review. So does a fill the blocking checks refuse:
        // approval refuses blocked rows, and a fill must not get around that.
        state: guessed || viaSkeleton || blocked ? 'review' : targetState,
        blocked,
      });
      result.filled += 1;
      if (candidates.length > 1 || outvoted) result.alternatives += 1;
    }

    return result;
  })();
}

const INVISIBLE_MARKS = /[\u200e\u200f]/g;
const plainText = (text: string): string => text.replace(INVISIBLE_MARKS, '').trim();

/**
 * The skeleton step: the lowest-id identity row of the group (translation equals
 * its source), but only when no row of the group changes the placeholder
 * sequence. Otherwise null and the unit stays unmatched. The caller writes the
 * unit's own source, not the entry's translation.
 */
export function skeletonEntry(rows: readonly Candidate[], unitSource: string): Candidate | null {
  if (rows.length === 0 || unitSource === '') return null;
  const reorders = rows.some(
    (row) => placeholdersOf(row.sourceText).join(' ') !== placeholdersOf(row.translation).join(' '),
  );
  if (reorders) return null;
  const identity = rows
    .filter((row) => plainText(row.translation) === plainText(row.sourceText))
    .sort((a, b) => a.entryId - b.entryId);
  return identity[0] ?? null;
}

/** One entry per wording: the same translation under two tags is not a choice. */
export function distinct<T extends { translation: string; translationPlural: string | null }>(
  candidates: readonly T[],
): T[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.translation}\u001f${candidate.translationPlural ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

interface UnitRow {
  id: number;
  msgid: string;
  msgidPlural: string | null;
}

function countUntranslated(db: Db, projectId: number): number {
  const row = db
    .prepare(
      `SELECT count(*) AS n FROM translation_units WHERE project_id = ? AND state = 'untranslated'`,
    )
    .get(projectId) as { n: number };
  return row.n;
}

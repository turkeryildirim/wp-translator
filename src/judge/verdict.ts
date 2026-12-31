import type { Db } from '../db/open.ts';
import { sentenceStart, sourceHash, sourceSkeletonHash, sourceVariantHash, variantText } from '../glossary/key.ts';
import { skeletonEntry, type Candidate, agreeVariants, OWN_ROW_SQL } from '../glossary/match.ts';
import { affixes } from '../text/whitespace.ts';
import { checkTranslation } from '../quality/check.ts';
import { repairTranslationUnit } from '../quality/repair.ts';
import { storedTranslationMatches } from '../ai/translationMemory.ts';
import { questionKey, recallAnyRules } from '../ai/memory.ts';
import { partitionFailures } from './rules.ts';
import { sameWording } from '../text/wording.ts';

/**
 * What to do with a translation somebody else submitted.
 *
 * `exact` and `flagged` are reached without a model: the glossary already holds
 * this wording, or a quality check refuses it. `agreed` rests on the model's
 * opinion, and `unknown` leaves the submission for review.
 */
export type Verdict = 'exact' | 'agreed' | 'flagged' | 'unknown';

/**
 * What a verdict rests on: a quality check, the glossary, something the model
 * said earlier (memory), or the model's answer to this very question.
 */
export type Basis = 'check' | 'glossary' | 'memory' | 'model';

/** One pending translation, as the review page presents it. */
export interface Submission {
  /** GlotPress's translation id, which is what `-set-status/` takes. */
  id: number;
  source: string;
  sourcePlural?: string;
  context?: string;
  translation: string;
  translationPlural?: string;
}

/**
 * The exact question a submission puts to the model, hashed as the memory key.
 *
 * `msgctxt` is part of the question because it is part of what the model is shown
 * and changes the answer: `Draft` as a post status and `Draft` as a verb are two
 * questions. It is the only key in the tool that reads a context — matching never
 * does — and that is why: this one is a model's opinion, not a glossary lookup.
 */
export const judgeKey = (submission: Submission): string =>
  questionKey([
    submission.source,
    submission.sourcePlural ?? '',
    submission.context ?? '',
    submission.translation,
    submission.translationPlural ?? '',
  ]);

/** A glossary wording, with its plural where the entry has one. */
export interface Wording {
  translation: string;
  plural?: string;
}

/**
 * A submission on its way to the model, with what the local stage learned.
 * Built internally by `judgeSubmissions`; never read from a request.
 */
export interface OpenSubmission extends Submission {
  /** Short hints for the reviewer: glossary wordings, heuristic check messages. */
  evidence?: string[];
  /** The glossary's only wording, offered when the model proposes none of its own. */
  fallback?: Wording;
}

export interface Judgement {
  id: number;
  verdict: Verdict;
  /** What the verdict rests on. */
  basis: Basis;
  /** Why, in the owner's language, ready to show beside the row. */
  reason: string;
  /** The wording the glossary or the model would have used, where it differs. */
  expected?: string;
  /**
   * One wording the owner can apply to the row unchanged, where there is one.
   * Separate from `expected`, which is for reading and may name several.
   */
  proposal?: string;
}

/**
 * A wording safe to offer for a single click, or nothing.
 *
 * Whatever is applied to a row this way has never been reviewed, so it passes
 * the same checks as a translation of the tool's own. A plural source needs
 * every form and one wording is not — `checkTranslation` reports that too.
 */
export function proposalFor(
  submission: Submission,
  wording: string,
  wordingPlural?: string,
): string | undefined {
  if (!wording.trim()) return undefined;

  const repaired = repairTranslationUnit(
    submission.source,
    wording,
    submission.sourcePlural,
    wordingPlural,
  );

  const failures = checkTranslation({
    ordinal: 0,
    msgid: submission.source,
    ...(submission.sourcePlural ? { msgidPlural: submission.sourcePlural } : {}),
    msgstr: repaired.translation,
    ...(repaired.translationPlural ? { msgstrPlural: repaired.translationPlural } : {}),
  });

  return failures.length === 0 ? repaired.translation : undefined;
}

/** Why the checks refuse a wording, in one line, or null when they do not. */
export function refusalFor(
  submission: Submission,
  wording: string,
  wordingPlural?: string,
): string | null {
  const repaired = repairTranslationUnit(
    submission.source,
    wording,
    submission.sourcePlural,
    wordingPlural,
  );

  const failures = checkTranslation({
    ordinal: 0,
    msgid: submission.source,
    ...(submission.sourcePlural ? { msgidPlural: submission.sourcePlural } : {}),
    msgstr: repaired.translation,
    ...(repaired.translationPlural ? { msgstrPlural: repaired.translationPlural } : {}),
  });

  return failures.length === 0 ? null : failures.map((failure) => failure.message).join(' · ');
}

/** Hints from the local stage for a row it could not settle. */
export interface LocalHints {
  evidence: string[];
  fallback?: Wording;
}

/** True when `judgeLocally` settled the row rather than handing back hints. */
export const isDecided = (result: Judgement | LocalHints): result is Judgement =>
  'verdict' in result;

/**
 * Judge a submission on the evidence that needs no model.
 *
 * Returns a judgement only where the evidence is objective: a check that states
 * a fact (see `rules.ts`) or the glossary holding exactly this wording for this
 * context. Heuristic check failures and glossary disagreement are NOT decisions
 * — the owner's glossary is one wording of a term, and other correct ones exist
 * — so they come back as `evidence` for the model to weigh. `null` means there
 * is nothing to say and the model is simply asked.
 */
export function judgeLocally(
  db: Db,
  submission: Submission,
  _tagIds?: readonly number[],
): Judgement | LocalHints | null {
  const failures = checkTranslation({
    ordinal: 0,
    msgid: submission.source,
    ...(submission.sourcePlural ? { msgidPlural: submission.sourcePlural } : {}),
    msgstr: submission.translation,
    ...(submission.translationPlural ? { msgstrPlural: submission.translationPlural } : {}),
  });

  const { objective, heuristic } = partitionFailures(failures);

  // Edge whitespace is deterministic and recoverable. Keep the row flagged,
  // but carry the exact repair so queue auto-update can fix it without asking
  // a model to guess whether the space was intentional.
  const repaired = repairTranslationUnit(
    submission.source,
    submission.translation,
    submission.sourcePlural,
    submission.translationPlural,
  );
  const hasEdgeWhitespaceFailure = failures.some(
    (failure) => failure.rule === 'leading-whitespace' || failure.rule === 'trailing-whitespace',
  );
  if (
    hasEdgeWhitespaceFailure &&
    repaired.repaired &&
    repaired.translation !== submission.translation &&
    !submission.sourcePlural
  ) {
    const repairedFailures = checkTranslation({
      ordinal: 0,
      msgid: submission.source,
      msgstr: repaired.translation,
    });
    if (repairedFailures.length === 0) {
      return {
        id: submission.id,
        verdict: 'flagged',
        basis: 'check',
        reason: 'Kenar boşlukları kaynakla eşleşmiyor; mekanik olarak düzeltilebilir.',
        proposal: repaired.translation,
      };
    }
  }

  if (objective.length > 0) {
    return {
      id: submission.id,
      verdict: 'flagged',
      basis: 'check',
      reason: objective.map((failure) => failure.message).join(' · '),
    };
  }

  // Terim Bankası (read-only trusted wordings) and Sözlük (the owner's terms),
  // both under any tag: the project's tags do not matter. Rows the owner switched off are in neither.
  const known = judgeWordings(db, submission);

  const evidence = heuristic.map((failure) => `Kalite uyarısı: ${failure.message}`);

  if (known.length > 0) {
    const plural = submission.translationPlural ?? '';
    const equal = known.filter(
      (entry) => sameWording(entry.translation, submission.translation) && sameWording(entry.plural, plural),
    );

    // A heuristic failure keeps the row away from the glossary shortcut: the
    // wording may be the glossary's and still be misspelt in this string.
    if (equal.length > 0 && heuristic.length === 0) {
      // The glossary matches on text alone and records, as information, the
      // contexts a wording was seen under. A submission that names a context
      // is `exact` only when an equal entry was recorded under that same
      // context (an entry with no recorded contexts therefore vouches for none
      // of them); a submission WITHOUT a msgctxt has nothing to contradict, so
      // an equal entry makes it `exact` whatever contexts the entry carries.
      // That last case is the owner's rule, not an oversight.
      const inContext = equal.some(
        (entry) =>
          !submission.context || contextsOf(db, entry.id).includes(submission.context),
      );
      if (inContext) {
        return {
          id: submission.id,
          verdict: 'exact',
          basis: 'glossary',
          reason: equalSources(equal),
        };
      }
      evidence.push(
        `${evidenceLabel(known)} karşılığı: ${wordingList(known)} (gönderilen çeviri orada var, ancak bu bağlam ("${submission.context}") için kayıtlı değil)`,
      );
    } else {
      evidence.push(`${evidenceLabel(known)} karşılığı: ${wordingList(known)}`);
    }

    // Sözlük, Terim Bankası, then AI Hafızası: a stored AI translation reading
    // exactly like this one settles it (never past a heuristic failure).
    const remembered = heuristic.length === 0 ? approvedFromMemory(db, submission) : null;
    if (remembered) return remembered;

    const distinct = [...new Map(known.map((e) => [`${e.translation}\u0000${e.plural ?? ''}`, e])).values()];
    const only = distinct.length === 1 ? distinct[0]! : undefined;
    return {
      evidence,
      ...(only
        ? { fallback: { translation: only.translation, ...(only.plural ? { plural: only.plural } : {}) } }
        : {}),
    };
  }

  // Nothing holds this exact source. Same order as a project fill (`applyGlossary`):
  // an edge-punctuation/case variant, then a placeholder skeleton. Each only
  // approves on an exact match of what the fill would have written; anything
  // else is evidence for the model, never a verdict.
  let fallback: Wording | undefined;
  const approvable = heuristic.length === 0;

  const variants = variantMatches(db, submission);
  for (const match of variants) {
    if (approvable && match.equal) {
      return {
        id: submission.id,
        verdict: 'exact',
        basis: 'glossary',
        reason: `${match.label === 'Sözlük' ? "Sözlük'teki" : "Terim Bankası'ndaki"} karşılığın noktalama/harf farklı biçimi.`,
      };
    }
    evidence.push(`${match.label} karşılığı (noktalama/harf farklı kaynak): ${match.wordings.join(' · ')}`);
    fallback ??= match.only;
  }

  const skeletons = skeletonMatches(db, submission);
  for (const label of skeletons) {
    if (approvable && submission.translation === submission.source) {
      return {
        id: submission.id,
        verdict: 'exact',
        basis: 'glossary',
        reason: 'Yer tutucu kalıbı kaynağıyla aynı.',
      };
    }
    evidence.push(`${label} yer tutucu kalıbı çevrilmeden, kaynağıyla aynı bırakılıyor: ${submission.source}`);
    fallback ??= { translation: submission.source };
  }

  const remembered = approvable ? approvedFromMemory(db, submission) : null;
  if (remembered) return remembered;

  return evidence.length > 0 ? { evidence, ...(fallback ? { fallback } : {}) } : null;
}

type StoreLabel = 'Sözlük' | "Terim Bankası";

interface VariantMatch {
  label: StoreLabel;
  /** Every distinct re-edged wording the store offers (singular, with ` / plural`). */
  wordings: string[];
  /** The wording the fill would write, when the rows agree (`agreeVariants`). */
  only: Wording | undefined;
  /** The submission's translation reads like what the fill would write, ignoring case. */
  equal: boolean;
}

/**
 * Variant matches per store, mirroring the fill (`agreeVariants`): a store can
 * approve only with the reading the fill would write; every distinct reading is
 * listed as evidence.
 */
function variantMatches(db: Db, submission: Submission): VariantMatch[] {
  const shape = affixes(submission.source);
  const pluralShape = submission.sourcePlural === undefined ? null : affixes(submission.sourcePlural);
  const { terms, memory } = glossaryVariantEntries(db, submission);
  const out: VariantMatch[] = [];

  for (const [label, rows] of [['Sözlük', terms], ["Terim Bankası", memory]] as const) {
    if (rows.length === 0) continue;
    const { readings, agreed } = agreeVariants(rows, shape.core, pluralShape?.core ?? null);
    const only = agreed ?? undefined;
    out.push({
      label,
      wordings: readings.map((r) =>
        r.translationPlural !== null ? `${r.translation} / ${r.translationPlural}` : r.translation,
      ),
      only: only
        ? {
            translation: only.translation,
            ...(only.translationPlural !== null ? { plural: only.translationPlural } : {}),
          }
        : undefined,
      equal:
        only !== undefined &&
        sameWording(only.translation, submission.translation) &&
        (submission.sourcePlural === undefined
          ? true
          : only.translationPlural !== null &&
            sameWording(only.translationPlural, submission.translationPlural)),
    });
  }
  return out;
}

/** The stores whose skeleton group admits this submission (see `skeletonEntry`). */
function skeletonMatches(db: Db, submission: Submission): StoreLabel[] {
  const hash = sourceSkeletonHash(submission.source, submission.sourcePlural);
  if (hash === null) return [];
  const { terms, memory } = glossarySkeletonEntries(db, hash);
  const labels: StoreLabel[] = [];
  if (skeletonEntry(terms, submission.source)) labels.push('Sözlük');
  if (skeletonEntry(memory, submission.source)) labels.push("Terim Bankası");
  return labels;
}

const ENTRY_COLUMNS = `id AS entryId, translation, translation_plural AS translationPlural,
              source_text AS sourceText, source_plural AS sourcePlural`;

/** Approval on the strength of an equal stored AI translation, or null (the model is asked). */
function approvedFromMemory(db: Db, submission: Submission): Judgement | null {
  // A stored rejection of this very pair wins over a stored translation that
  // happens to read the same: the row goes on to the judge, which reuses it.
  if (recallAnyRules<Judgement>(db, 'judgement', judgeKey(submission)).some((row) => row.answer.verdict === 'flagged')) {
    return null;
  }
  const same = storedTranslationMatches(
    db,
    { source: submission.source, sourcePlural: submission.sourcePlural, context: submission.context },
    submission.translation,
    submission.translationPlural,
  );
  return same
    ? { id: submission.id, verdict: 'agreed', basis: 'memory', reason: 'AI hafızasındaki çeviriyle aynı.' }
    : null;
}

/** "Terim Bankası", "Sözlük" or both, naming where the wording was found. */
function evidenceLabel(entries: readonly { kind: 'memory' | 'term' }[]): string {
  const memory = entries.some((entry) => entry.kind === 'memory');
  const term = entries.some((entry) => entry.kind === 'term');
  return memory && term ? "Terim Bankası/Sözlük" : term ? 'Sözlük' : "Terim Bankası";
}

const equalSources = (equal: readonly { kind: 'memory' | 'term' }[]): string =>
  equal.some((entry) => entry.kind === 'memory') && equal.some((entry) => entry.kind === 'term')
    ? "Terim Bankası'ndaki ve Sözlük'teki karşılığın aynısı."
    : equal.some((entry) => entry.kind === 'term')
      ? "Sözlük'teki karşılığın aynısı."
      : "Terim Bankası'ndaki karşılığın aynısı.";

const wordingList = (known: readonly { translation: string; plural: string | null }[]): string =>
  [...new Set(known.map((entry) => entry.translation))].join(' / ');

/** The contexts recorded for a glossary entry (primary-key lookup). */
function contextsOf(db: Db, entryId: number): string[] {
  return (
    db
      .prepare(`SELECT msgctxt FROM glossary_entry_contexts WHERE entry_id = ?`)
      .all(entryId) as { msgctxt: string }[]
  ).map((row) => row.msgctxt);
}

/**
 * Variant rows per store, as the fill reads them. Sözlük (`pos IS NOT NULL`) is
 * keyed on the singular only (`idx_glossary_term_variant`) and a plural source
 * needs a row with both plural halves; Terim Bankası (`pos IS NULL`,
 * `ignored = 0`) is keyed on singular and plural (`idx_glossary_variant`).
 * Rows that match the exact source are not variants of it and are left to the caller.
 */
export function glossaryVariantEntries(
  db: Db,
  submission: Submission,
): { terms: Candidate[]; memory: Candidate[] } {
  const shape = affixes(submission.source);
  const pluralShape = submission.sourcePlural === undefined ? null : affixes(submission.sourcePlural);
  const termHash = sourceVariantHash(shape.core, null);
  const memoryHash = sourceVariantHash(shape.core, pluralShape?.core);

  const sameShape = (row: Candidate): boolean =>
    pluralShape === null
      ? row.sourcePlural === null
      : row.sourcePlural !== null &&
        row.translationPlural !== null &&
        variantText(row.sourcePlural) === variantText(pluralShape.core);

  const terms =
    termHash === null
      ? []
      : (db
          .prepare(
            `SELECT ${ENTRY_COLUMNS}, ${OWN_ROW_SQL} AS own FROM glossary_entries
              WHERE source_variant_hash(source_text, NULL) = ? AND pos IS NOT NULL AND ignored = 0
              ORDER BY own DESC, id ASC`,
          )
          .all(termHash) as Candidate[]
        ).filter(sameShape);
  const memory =
    memoryHash === null
      ? []
      : (db
          .prepare(
            `SELECT ${ENTRY_COLUMNS} FROM glossary_entries
              WHERE source_variant_hash(source_text, source_plural) = ? AND pos IS NULL AND ignored = 0`,
          )
          .all(memoryHash) as Candidate[]);
  return { terms, memory };
}

/** Rows of both stores sharing a placeholder skeleton (`idx_glossary_skeleton`). */
export function glossarySkeletonEntries(
  db: Db,
  hash: string,
): { terms: Candidate[]; memory: Candidate[] } {
  const terms = db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM glossary_entries
        WHERE source_skeleton_hash(source_text, source_plural) = ? AND pos IS NOT NULL AND ignored = 0`,
    )
    .all(hash) as Candidate[];
  const memory = db
    .prepare(
      `SELECT ${ENTRY_COLUMNS} FROM glossary_entries
        WHERE source_skeleton_hash(source_text, source_plural) = ? AND pos IS NULL AND ignored = 0`,
    )
    .all(hash) as Candidate[];
  return { terms, memory };
}

/** Where a wording was found: the Terim Bankası (pos IS NULL) or the Sözlük (pos IS NOT NULL). */
export interface KnownWording {
  id: number;
  translation: string;
  plural: string | null;
  kind: 'memory' | 'term';
}

/**
 * Every translation the owner's stores hold for this source, for judging, Sözlük first.
 *
 * Both stores are read under any tag; the project's tags do not matter.
 * Rows with `ignored = 1` are never returned. Both lookups go through
 * `idx_glossary_source (source_hash, tag_id)`; `tagIds` is accepted for the
 * callers' sake and no longer read.
 */
export function judgeWordings(
  db: Db,
  submission: Submission,
  _tagIds?: readonly number[],
): KnownWording[] {
  const hash = sourceHash(submission.source, submission.sourcePlural);
  const terms = db
    .prepare(
      `SELECT id, translation, translation_plural AS plural, 'term' AS kind
         FROM glossary_entries
        WHERE source_hash = ? AND pos IS NOT NULL AND ignored = 0`,
    )
    .all(hash) as KnownWording[];
  // The wording a fill would write (`sentenceStart`), not the stored spelling.
  for (const term of terms) {
    term.translation = sentenceStart(submission.source, term.translation);
    if (term.plural !== null) term.plural = sentenceStart(submission.sourcePlural ?? '', term.plural);
  }
  const memory = glossaryWordings(db, submission).map((entry) => ({ ...entry, kind: 'memory' as const }));
  return [...terms, ...memory];
}

/** Every Terim Bankası translation for this source, under any tag (ignored rows excluded). */
export function glossaryWordings(
  db: Db,
  submission: Submission,
  _tagIds?: readonly number[],
): { id: number; translation: string; plural: string | null }[] {
  return db
    .prepare(
      `SELECT id, translation, translation_plural AS plural
         FROM glossary_entries
        WHERE source_hash = ? AND pos IS NULL AND ignored = 0`,
    )
    .all(sourceHash(submission.source, submission.sourcePlural)) as {
    id: number;
    translation: string;
    plural: string | null;
  }[];
}

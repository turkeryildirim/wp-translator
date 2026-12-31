import { createHash } from 'node:crypto';
import type { Db } from '../db/open.ts';
import { affixes, markUsed, questionKey, reapply, recall, recallAnyRules, recallVariant, remember } from './memory.ts';
import { candidateKeys, collectTerms, MAX_TERMS } from '../glossary/terminology.ts';
import { carryVariant, splitEdges, variantText } from '../glossary/key.ts';
import { PROMPT_TEMPLATE } from '../translate/prompt.ts';
import { unescapeEchoedQuotes } from '../text/escapes.ts';
import { checkTranslation, type CheckFailure } from '../quality/check.ts';
import { repairTranslationUnit } from '../quality/repair.ts';
import { sameWording } from '../text/wording.ts';
import type { RequestItem, ResponseItem, TranslationContext } from '../translate/types.ts';

/** What the store holds for one source: the translation, without its shape. */
interface Stored {
  t: string;
  tp?: string;
}

export const keyOf = (item: RequestItem): string =>
  questionKey([
    'translation-v3',
    affixes(item.s).core,
    item.p ? affixes(item.p).core : '',
    item.c ?? '',
    item.n ?? '',
  ]);

/**
 * The fallback key: the same question as `keyOf` (context and note included),
 * except that the source's edge punctuation and case are dropped, so an answer
 * stored for `search` is found again for `Search`, `search...` or `(search)`.
 * Only singular questions have one; the scope (rules) hash is shared with the
 * exact key.
 */
export function variantKeyOf(item: RequestItem): string | null {
  if (item.p) return null;
  const text = variantText(affixes(item.s).core);
  if (!text) return null;
  return questionKey(['translation-v3-variant', text, '', item.c ?? '', item.n ?? '']);
}

const sha = (text: string): string => createHash('sha256').update(text).digest('hex');

/** Identifies the prompt's static text, so rewording an instruction retires the answers given under it. */
const TEMPLATE_DIGEST = sha(PROMPT_TEMPLATE);

export interface TranslationMemoryScope {
  context: TranslationContext;
  provider: string;
  model: string | null;
  agent?: string | undefined;
}

/**
 * The rules one answer was given under: the style guide, the glossary terms
 * that occur in THIS item's source (so the same string hits across batches and
 * projects, whatever else shared its request), the engine, the model actually
 * used (`default` when none was chosen; a bare style-guide string scope has no
 * engine or model) and the prompt template's digest. The
 * project is deliberately not part of it. A changed term, model or instruction
 * simply stops matching old rows; it is only a cache.
 */
function scopeKey(scope: TranslationMemoryScope | string, item: RequestItem): string {
  const guide = typeof scope === 'string' ? scope : scope.context.styleGuide;
  const all = typeof scope === 'string' ? [] : scope.context.terms;
  let own: typeof all = [];
  if (all.length > 0) {
    const keys = candidateKeys([item.s, item.p ?? '']);
    own = all.filter((term) => keys.has(variantText(term.source))).sort((a, b) => a.source.localeCompare(b.source));
  }
  return sha(
    JSON.stringify({
      guide,
      terms: own,
      engine: typeof scope === 'string' ? '' : scope.provider,
      model: (typeof scope === 'string' ? null : scope.model) ?? 'default',
      template: TEMPLATE_DIGEST,
    }),
  );
}

export interface Split {
  /** Answers the store already had, shaped to the strings that asked for them. */
  known: Map<number, ResponseItem>;
  /**
   * The rest, worth paying a model for — with their surrounding whitespace
   * stripped. The model is asked what the words mean, not what shape they came
   * in, and `reshape` puts the shape back on the answer.
   */
  ask: RequestItem[];
  /** Item ids in `known` that were served through the edge/case variant key, not the exact one. */
  variant: Set<number>;
}

/**
 * An answer stored for a variant of this source (`search` for `Search.`), or
 * null. It is used only when every row under the variant key agrees on the
 * answer once re-edged and re-cased for this unit; the answer then takes this
 * unit's own edge punctuation and case, as a glossary variant fill does (`carryVariant`). A result that
 * fails the quality checks against this source is a miss.
 */
function recallViaVariant(db: Db, item: RequestItem, rulesHash: string): string | null {
  const variantHash = variantKeyOf(item);
  if (variantHash === null) return null;
  const rows = recallVariant<Stored>(db, 'translation', variantHash, rulesHash).filter(
    (row) => !row.answer.tp && row.answer.t,
  );
  if (rows.length === 0) return null;
  const core = affixes(item.s).core;
  // Each stored answer is re-edged and re-cased for this unit first, so `Ara`
  // (stored for `Search`) and `ara` (stored for `search`) count as one answer.
  const readings = new Map<string, string>();
  for (const row of rows) {
    const reading = carryVariant(core, affixes(row.sourceText).core, row.answer.t);
    readings.set(splitEdges(reading).core, reading);
  }
  if (readings.size !== 1) return null;
  const edged = [...readings.values()][0]!;
  const failures = checkTranslation({ ordinal: 0, msgid: core, msgstr: edged });
  if (failures.length > 0) return null;

  for (const row of rows) markUsed(db, row.id);
  return edged;
}

/**
 * The answer stored for this very question under ANY rules (another style guide,
 * model, engine or project), when every stored row agrees on it; the lowest-id
 * row is counted as used. Null when there is none or the rows disagree.
 */
function recallAgreed(db: Db, item: RequestItem): Stored | null {
  const rows = recallAnyRules<Stored>(db, 'translation', keyOf(item)).filter((row) => row.answer.t);
  if (rows.length === 0) return null;
  const first = rows.reduce((low, row) => (row.id < low.id ? row : low));
  const same = rows.every(
    (row) => row.answer.t === first.answer.t && (!item.p || (row.answer.tp ?? '') === (first.answer.tp ?? '')),
  );
  if (!same || (item.p && !first.answer.tp)) return null;
  markUsed(db, first.id);
  return first.answer;
}

/**
 * Take out of a batch whatever the model has already answered under these rules.
 *
 * The stored answer is the bare translation; the surrounding whitespace comes
 * from the string being answered now, so `Save` and `  Save ` share one entry
 * and each still gets its own shape back.
 */
export function splitByMemory(
  db: Db,
  items: readonly RequestItem[],
  scope: TranslationMemoryScope | string,
): Split {
  const known = new Map<number, ResponseItem>();
  const ask: RequestItem[] = [];
  const variant = new Set<number>();

  for (const item of items) {
    const rulesHash = scopeKey(scope, item);
    const stored = recall<Stored>(db, 'translation', keyOf(item), rulesHash);
    const agreed = stored ? null : recallAgreed(db, item);
    if (!stored && !agreed && !item.p) {
      const viaVariant = recallViaVariant(db, item, rulesHash);
      if (viaVariant !== null) {
        known.set(item.i, { i: item.i, t: reapply(unescapeEchoedQuotes(item.s, viaVariant), affixes(item.s)) });
        variant.add(item.i);
        continue;
      }
    }
    const answerStored = stored?.answer ?? agreed;
    // An answer from before a rule was added is asked again, not refused for ever.
    if (!answerStored || (item.p && !answerStored.tp) || refusalOf(item, answerStored).length > 0) {
      ask.push({
        ...item,
        s: affixes(item.s).core,
        ...(item.p ? { p: affixes(item.p).core } : {}),
      });
      continue;
    }

    // Repaired on the way out rather than on the way in: an answer stored
    // before the repair existed is still in here, and reading it is what the
    // owner hits — memory is never asked again, so a wording the checks refuse
    // would be refused for ever.
    const answer: ResponseItem = {
      i: item.i,
      t: reapply(unescapeEchoedQuotes(item.s, answerStored.t), affixes(item.s)),
    };
    if (answerStored.tp && item.p) {
      answer.tp = reapply(unescapeEchoedQuotes(item.p, answerStored.tp), affixes(item.p));
    }
    known.set(item.i, answer);
  }

  return { known, ask, variant };
}

/** Whether any row, under any rules, could answer this item. Index searches only (test/index-plans.test.ts). */
export function mayBeRemembered(db: Db, item: RequestItem): boolean {
  if (db.prepare(`SELECT 1 FROM ai_memory WHERE kind = 'translation' AND key_hash = ? LIMIT 1`).get(keyOf(item))) {
    return true;
  }
  const variantHash = variantKeyOf(item);
  if (variantHash === null) return false;
  return Boolean(
    db.prepare(`SELECT 1 FROM ai_memory WHERE kind = 'translation' AND variant_hash = ? LIMIT 1`).get(variantHash),
  );
}

/**
 * The stored answer for one string, under the rules that apply to it alone (its
 * own terms, so `scope.context.terms` is ignored), or undefined.
 */
export function recallItem(
  db: Db,
  projectId: number,
  item: RequestItem,
  scope: TranslationMemoryScope,
): ResponseItem | undefined {
  // Most strings were never asked; their terms need not be looked up.
  if (!mayBeRemembered(db, item)) return undefined;
  const terms = collectTerms(db, projectId, item.p ? [item.s, item.p] : [item.s]);
  return splitByMemory(db, [item], { ...scope, context: { ...scope.context, terms } }).known.get(item.i);
}

/**
 * Keep a batch's answers, each under its own string's terms: the key `recallItem`
 * looks up. `scope.context.terms` is the list collected for the batch. Below the
 * prompt's cap it holds every item's terms and is used as it is (the rules hash
 * picks each item's own); at the cap it may have been cut, and an answer stored
 * under that would not be found again, so each item's terms are collected anew.
 */
export function rememberItems(
  db: Db,
  projectId: number,
  asked: readonly RequestItem[],
  answers: readonly ResponseItem[],
  scope: TranslationMemoryScope,
): void {
  const byId = new Map(asked.map((item) => [item.i, item]));
  const cut = scope.context.terms.length >= MAX_TERMS;
  db.transaction(() => {
    for (const answer of answers) {
      const item = byId.get(answer.i);
      if (!item) continue;
      const terms = cut ? collectTerms(db, projectId, item.p ? [item.s, item.p] : [item.s]) : scope.context.terms;
      rememberTranslations(db, [item], [answer], { ...scope, context: { ...scope.context, terms } });
    }
  })();
}

/**
 * Put each source's surrounding whitespace back onto the answer given for it.
 *
 * The model was asked without it, so the answer comes back without it, and the
 * shape belongs to the string being translated rather than to the question.
 */
export function reshape(
  original: readonly RequestItem[],
  answers: readonly ResponseItem[],
): ResponseItem[] {
  const byId = new Map(original.map((item) => [item.i, item]));

  return answers.map((answer) => {
    const item = byId.get(answer.i);
    if (!item) return answer;

    const shaped: ResponseItem = { i: answer.i, t: reapply(answer.t, affixes(item.s)) };
    if (answer.tp && item.p) shaped.tp = reapply(answer.tp, affixes(item.p));
    else if (answer.tp) shaped.tp = answer.tp;
    return shaped;
  });
}

/** Keep what the model just said, stripped of the shape it was asked in. */
export function rememberTranslations(
  db: Db,
  asked: readonly RequestItem[],
  answers: readonly ResponseItem[],
  scope: TranslationMemoryScope | string,
  model: string | null = null,
): void {
  const byId = new Map(asked.map((item) => [item.i, item]));

  db.transaction(() => {
    for (const answer of answers) {
      const item = byId.get(answer.i);
      if (!item) continue;

      const stored = storedForm(item, answer);
      if (!stored) continue;

      remember(db, {
        kind: 'translation',
        keyHash: keyOf(item),
        rulesHash: scopeKey(scope, item),
        sourceText: affixes(item.s).core,
        question: { source: affixes(item.s).core, ...(item.p ? { plural: affixes(item.p).core } : {}), ...(item.c ? { context: item.c } : {}), ...(item.n ? { note: item.n } : {}) },
        answer: stored,
        model: typeof scope === 'string' ? model : scope.model,
        engine: typeof scope === 'string' ? null : scope.provider,
        variantHash: variantKeyOf(item),
      });
    }
  })();
}

/** Why the blocking checks refuse an answer to `item`, after the mechanical repairs; empty when they pass it. */
export function refusalOf(item: RequestItem, answer: { t: string; tp?: string | undefined }): CheckFailure[] {
  const repaired = repairTranslationUnit(item.s, answer.t, item.p, answer.tp);
  return checkTranslation({
    ordinal: 0, msgid: item.s, ...(item.p ? { msgidPlural: item.p } : {}),
    msgstr: repaired.translation,
    ...(repaired.translationPlural ? { msgstrPlural: repaired.translationPlural } : {}),
  });
}

/** An answer as the memory keeps it (repaired, without edge whitespace), or null when it keeps none. */
export function storedForm(item: RequestItem, answer: { t: string; tp?: string | undefined }): Stored | null {
  if (refusalOf(item, answer).length > 0) return null;
  const repaired = repairTranslationUnit(item.s, answer.t, item.p, answer.tp);
  const stored: Stored = { t: affixes(repaired.translation).core };
  if (repaired.translationPlural) stored.tp = affixes(repaired.translationPlural).core;
  return stored.t ? stored : null;
}

/** Does this stored answer, shaped for `item`, read like `translation`? */
export function readsAs(
  item: RequestItem,
  stored: { t?: string; tp?: string | undefined },
  translation: string,
  translationPlural?: string | undefined,
): boolean {
  if (!stored.t) return false;
  if (!sameWording(reapply(unescapeEchoedQuotes(item.s, stored.t), affixes(item.s)), translation)) return false;
  if (!item.p) return !translationPlural;
  if (!stored.tp) return false;
  return sameWording(reapply(unescapeEchoedQuotes(item.p, stored.tp), affixes(item.p)), translationPlural);
}

/**
 * Does a stored AI translation of this very question (same source, plural and
 * context, no developer note) read byte-for-byte like `translation`?
 *
 * Looked up under any rules hash, so an answer produced for another project,
 * model or style guide counts. An answer that differs is NOT a rejection here;
 * the caller simply goes on to the model. Nothing is written except a use count.
 */
export function storedTranslationMatches(
  db: Db,
  question: { source: string; sourcePlural?: string | undefined; context?: string | undefined },
  translation: string,
  translationPlural?: string | undefined,
): boolean {
  const item: RequestItem = {
    i: 0,
    s: question.source,
    ...(question.sourcePlural ? { p: question.sourcePlural } : {}),
    ...(question.context ? { c: question.context } : {}),
  };
  for (const row of recallAnyRules<Stored>(db, 'translation', keyOf(item))) {
    if (!readsAs(item, row.answer, translation, translationPlural)) continue;
    markUsed(db, row.id);
    return true;
  }
  return false;
}

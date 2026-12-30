import type { Db } from '../db/open.ts';
import { defaultTagId } from '../server/sources.ts';
import { sourceVariantHash, variantText } from './key.ts';

export interface Term {
  /** The glossary's own source form, which is what the model is shown. */
  source: string;
  /** Set (to true) when any reading comes from the official WordPress glossary. */
  official?: true;
  /** Every reading the glossary holds for this term, across the project's tags; official ones first. */
  readings: TermReading[];
}

export interface TermReading {
  translation: string;
  /** noun, verb, … from the official glossary. `archive` is arşiv or arşivle by this. */
  pos?: string;
  /** The official glossary's own note, where it has one. */
  note?: string;
  /** From the official WordPress glossary (`is_official = 1`). */
  official?: true;
}

/** Terms are short by definition; anything longer is a sentence, not a term. */
const MAX_WORDS = 3;
const MAX_LENGTH = 30;

/**
 * At most this many terms go into one prompt: official and longer (more specific) ones first.
 * Sized with the 25 strings a request holds (six per string).
 */
export const MAX_TERMS = 150;

/** Word-ish tokens. Deliberately ASCII: the source strings are English. */
const WORD = /[A-Za-z][A-Za-z'-]*/g;

/**
 * The statements behind `collectTerms`, exported so a test can ask SQLite for
 * their plans. Both look rows up by a case-folded key (`json_each` carries the
 * keys as one parameter, so a long batch cannot reach the host-parameter limit)
 * and never read the whole glossary:
 *
 * - terminology rows (`pos IS NOT NULL`) by `source_variant_hash(source_text, NULL)`,
 *   with `idx_glossary_term_variant` (migration 22); the plural is left out of
 *   the key so a term that has a `source_plural` is still found by its singular;
 * - Terim Bankası rows (`pos IS NULL`, `ignored = 0`: an ignored row is never
 *   shown to the model) by `source_variant_hash(source_text, source_plural)`,
 *   with `idx_glossary_variant`, which is partial on exactly that condition.
 */
export function termQueries(tagCount: number): { terms: string; memory: string } {
  const tags = Array.from({ length: tagCount }, () => '?').join(', ');
  const columns = `source_text AS source, translation, pos, note, is_official AS official`;
  return {
    terms:
      `SELECT ${columns} FROM glossary_entries
        WHERE pos IS NOT NULL AND source_variant_hash(source_text, NULL) IN (SELECT value FROM json_each(?))
          AND tag_id IN (${tags}) AND length(source_text) <= ${MAX_LENGTH}`,
    memory:
      `SELECT ${columns} FROM glossary_entries
        WHERE pos IS NULL AND ignored = 0 AND source_variant_hash(source_text, source_plural) IN (SELECT value FROM json_each(?))
          AND tag_id IN (${tags}) AND length(source_text) <= ${MAX_LENGTH}`,
  };
}

interface Row {
  source: string;
  translation: string;
  pos: string | null;
  note: string | null;
  official: number;
}

/**
 * Collect the glossary terms appearing inside a batch of source strings.
 *
 * Full-string matching reaches only a small part of a project; most strings
 * carry a term the glossary knows, often with more than one known translation.
 * Handing those to the model is what keeps `item` as `ürün` in one project and
 * `öge` in another.
 *
 * Terminology rows are always eligible. Translation-memory rows (`pos IS NULL`)
 * are whole-string translations (`In = İçinde`, `On = Açık`) and would mislead
 * as terminology, so only those of two or more words are. Candidates are
 * matched with conservative English inflection folded away (see `candidateKeys`);
 * that is for this lookup alone — glossary fills stay exact.
 */
export function collectTerms(db: Db, projectId: number, sources: readonly string[]): Term[] {
  const keys = lookups(sources);
  if (keys.size === 0) return [];

  const tagIds = [
    ...new Set([
      ...(db
        .prepare(`SELECT tag_id FROM project_tags WHERE project_id = ?`)
        .all(projectId) as { tag_id: number }[]).map((row) => row.tag_id),
      defaultTagId(db),
    ]),
  ];

  const variant = JSON.stringify([...keys].map((key) => sourceVariantHash(key, null)).filter((hash) => hash !== null));
  const queries = termQueries(tagIds.length);

  const rows: Row[] = [
    ...(db.prepare(queries.terms).all(variant, ...tagIds) as Row[]),
    ...(db.prepare(queries.memory).all(variant, ...tagIds) as Row[]).filter(
      (row) => (row.source.match(WORD)?.length ?? 0) >= 2,
    ),
  ];

  const found = new Map<string, Map<string, TermReading>>();
  for (const row of rows) {
    const source = variantText(row.source);
    if (!source || !keys.has(source)) continue;
    const readings = found.get(row.source) ?? found.set(row.source, new Map()).get(row.source)!;
    const key = `${row.pos ?? ''}\u0000${row.translation}`;
    const known = readings.get(key);
    if (known) {
      if (row.official) known.official = true;
      continue;
    }

    const reading: TermReading = { translation: row.translation };
    if (row.pos) reading.pos = row.pos;
    if (row.note) reading.note = row.note;
    if (row.official) reading.official = true;
    readings.set(key, reading);
  }

  const terms: Term[] = [...found].map(([source, readings]) => {
    const ordered = [...readings.values()].sort(
      (a, b) =>
        Number(b.official === true) - Number(a.official === true) ||
        compare(a.pos ?? '', b.pos ?? '') ||
        compare(a.translation, b.translation),
    );
    return {
      source,
      ...(ordered.some((reading) => reading.official) ? { official: true as const } : {}),
      readings: ordered,
    };
  });

  // Over the cap, official and more specific (longer) terms stay.
  const kept =
    terms.length <= MAX_TERMS
      ? terms
      : [...terms]
          .sort(
            (a, b) =>
              Number(b.official === true) - Number(a.official === true) ||
              b.source.length - a.source.length ||
              a.source.localeCompare(b.source),
          )
          .slice(0, MAX_TERMS);

  return kept.sort(
    (a, b) => Number(b.official === true) - Number(a.official === true) || a.source.localeCompare(b.source),
  );
}

const compare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

/**
 * Every lookup key a batch of strings can produce: each 1–3 word run, folded
 * the way `variantText` folds a glossary source, plus the same run with its
 * first or last word reduced to a plausible English base form. The text between
 * the words is kept, so words split by punctuation never read as a phrase.
 */
export function candidateKeys(sources: readonly string[]): Set<string> {
  return lookups(sources);
}

function lookups(sources: readonly string[]): Set<string> {
  const keys = new Set<string>();
  for (const source of sources) {
    for (const { words, gaps } of ngrams(source)) {
      const join = (replace: number, stem: string): string =>
        words.map((word, at) => (at === replace ? stem : word) + (gaps[at] ?? '')).join('');
      const written = join(-1, '');
      keys.add(variantText(written));
      for (const index of new Set([0, words.length - 1])) {
        for (const stem of baseForms(words[index]!)) keys.add(variantText(join(index, stem)));
      }
    }
  }
  keys.delete('');
  return keys;
}

/** Shortest stem an `-s` cut may leave (`pages` → `page`). */
const MIN_STEM_S = 3;
/** Shortest stem an `-ed`/`-ing` cut may leave (`loading` → `load`; `see` is not `seed` minus `d`). */
const MIN_STEM_ED_ING = 4;

/** Words that only look inflected: cutting them yields an unrelated word (`news` → `new`). */
const NOT_INFLECTIONS = new Set([
  'news', 'series', 'species', 'this', 'thing', 'being', 'string', 'seed', 'need', 'speed', 'feed',
  'does', 'goes', 'doing', 'going', 'status', 'address', 'access', 'class', 'process', 'always',
  'perhaps', 'during', 'nothing', 'something', 'anything', 'everything', 'shed', 'sped', 'bred', 'fled', 'sled',
]);

/**
 * Conservative English base forms of a word, one level deep:
 * `plugins` → plugin, `categories` → category, `boxes` → box, `logged` → log,
 * `dated` → date, `loading` → load, `logging` → log. Several can come back;
 * all are only lookup keys, and one that names nothing in the glossary matches
 * nothing. A form is returned only when it differs from the word; words of four
 * letters or fewer and the listed non-inflections are left alone (the one
 * exception is `used` → `use`, a lone `-d`).
 */
export function baseForms(word: string): string[] {
  const lower = word.toLowerCase();
  const w = lower.replace(/['’]s$/, '');
  const forms = new Set<string>();
  const add = (stem: string, min: number): void => {
    if (stem.length >= min && stem !== lower) forms.add(stem);
  };
  if (NOT_INFLECTIONS.has(lower) || NOT_INFLECTIONS.has(w)) return [];

  add(w, MIN_STEM_S);
  if (w.length <= 4) {
    if (/[^aeiou]ed$/.test(w)) add(w.slice(0, -1), 3);
    return [...forms];
  }
  const undouble = (stem: string): void => {
    if (stem.length >= MIN_STEM_ED_ING && /([b-df-hj-np-tv-z])\1$/.test(stem)) add(stem.slice(0, -1), 3);
  };

  if (/ies$/.test(w)) add(`${w.slice(0, -3)}y`, MIN_STEM_S);
  if (/[^su]s$/.test(w) && !/ss$/.test(w) && !/ies$/.test(w)) add(w.slice(0, -1), MIN_STEM_S);
  if (/(?:s|x|z|ch|sh|o)es$/.test(w)) add(w.slice(0, -2), MIN_STEM_S);
  if (/ied$/.test(w)) add(`${w.slice(0, -3)}y`, MIN_STEM_ED_ING);
  if (/ed$/.test(w) && !/ied$/.test(w)) {
    add(w.slice(0, -2), MIN_STEM_ED_ING);
    add(w.slice(0, -1), MIN_STEM_ED_ING);
    undouble(w.slice(0, -2));
  }
  if (/ing$/.test(w)) {
    const base = w.slice(0, -3);
    add(base, MIN_STEM_ED_ING);
    add(`${base}e`, MIN_STEM_ED_ING);
    undouble(base);
  }
  return [...forms];
}

/** Every 1–3 word run: its words, and the text that followed each of them inside the run. */
function ngrams(text: string): { words: string[]; gaps: string[] }[] {
  const matches = [...text.matchAll(WORD)];
  const out: { words: string[]; gaps: string[] }[] = [];
  for (let size = 1; size <= MAX_WORDS; size += 1) {
    for (let start = 0; start + size <= matches.length; start += 1) {
      const run = matches.slice(start, start + size);
      out.push({
        words: run.map((match) => match[0]),
        gaps: run.map((match, at) => {
          const next = run[at + 1];
          return next ? text.slice(match.index! + match[0].length, next.index!) : '';
        }),
      });
    }
  }
  return out;
}

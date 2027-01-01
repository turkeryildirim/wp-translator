import { createHash } from 'node:crypto';
import { isDateFormat } from './termCase.ts';

/** Separates singular from plural so `("a\u001fb", "")` cannot collide with `("a", "b")`. */
const FIELD_SEPARATOR = '\u001f';

/**
 * The glossary's lookup key for a source string.
 *
 * Hashing rather than indexing the text keeps the unique index compact —
 * WooCommerce source strings run to several hundred characters — and matching is
 * byte-exact, so distinct source variants retain their own identity.
 */
export function sourceHash(msgid: string, msgidPlural?: string): string {
  return createHash('sha256')
    .update(msgid + FIELD_SEPARATOR + (msgidPlural ?? ''))
    .digest('hex');
}

// The one definition of an edge mark, shared by `variantText` and `splitEdges`
// so the two cannot drift. Only these surrounding marks are removed; technical
// characters (`_`, `/`, `&`, `%@`, `$@`, `###`, `?`) and all interior
// characters retain their meaning. A change here changes the stored expression
// index keys (see the migrations list).
const MARK_CHARS = '.,:!…\\p{Pd}−()[\\]\'"`‘’‚‛“”„‟«»‹›→←•';
const MARK = `[${MARK_CHARS}]|↗[\\uFE0E\\uFE0F]?|&(?:hellip|#8230|mdash|#8212|rarr|larr|raquo|#187);`;
// `+`, `*` and `#` are marks only in front of a word (`#website`, `+ Add`,
// `* required`), never in `#%s`, `#1`, `**bold**`, `C#` or `Name *`.
const LEAD_ONLY_MARK = '[+*#](?=\\s*\\p{L})';
/** The longest mark (`&hellip;`), so the end of a string is read in constant time. */
const LONGEST_MARK = 8;

const LEADING_MARK = new RegExp(`(?:${MARK}|${LEAD_ONLY_MARK})`, 'uy');
const TRAILING_MARK = new RegExp(`(?:${MARK})$`, 'u');
const SPACE = /\s/;

// Both sides are scanned one mark at a time: an unanchored `(?:\s*mark)+$` is
// quadratic on long runs of whitespace.
const skipSpaces = (text: string, from: number): number => {
  let at = from;
  while (at < text.length && SPACE.test(text[at]!)) at += 1;
  return at;
};
const skipSpacesBack = (text: string, from: number): number => {
  let at = from;
  while (at > 0 && SPACE.test(text[at - 1]!)) at -= 1;
  return at;
};
/** Where the leading mark at `at` ends, or `at` when there is none. */
const afterLeadingMark = (text: string, at: number): number => {
  LEADING_MARK.lastIndex = at;
  return LEADING_MARK.test(text) ? LEADING_MARK.lastIndex : at;
};
/** Where the mark ending at `end` begins, or `end` when there is none. */
const beforeTrailingMark = (text: string, end: number): number => {
  const found = TRAILING_MARK.exec(text.slice(Math.max(0, end - LONGEST_MARK), end));
  return found ? end - found[0].length : end;
};

export function variantText(text: string): string {
  let start = skipSpaces(text, 0);
  for (let next = afterLeadingMark(text, start); next > start; next = afterLeadingMark(text, start)) {
    start = skipSpaces(text, next);
  }
  const rest = text.slice(start);
  let end = skipSpacesBack(rest, rest.length);
  for (let next = beforeTrailingMark(rest, end); next < end; next = beforeTrailingMark(rest, end)) {
    end = skipSpacesBack(rest, next);
  }
  return rest.slice(0, end).toLowerCase();
}

/** A separate lookup key; it never replaces the source's exact identity. */
export function sourceVariantHash(msgid: string, msgidPlural?: string | null): string | null {
  const singular = variantText(msgid);
  const plural = msgidPlural == null ? '' : variantText(msgidPlural);
  if (!singular || (msgidPlural != null && !plural)) return null;
  return sourceHash(singular, plural);
}

// The whitespace between a mark and the core belongs to the edge (`— Select —`),
// so it travels with the marks; whitespace outside the marks is left to `affixes`.
/** A string's own edge punctuation (with the spaces between it and the core) and what lies between. */
export function splitEdges(text: string): { lead: string; core: string; trail: string } {
  let start = 0;
  for (let next = afterLeadingMark(text, start); next > start; next = afterLeadingMark(text, start)) {
    start = skipSpaces(text, next);
  }
  const rest = text.slice(start);
  let end = rest.length;
  for (let next = beforeTrailingMark(rest, end); next < end; next = beforeTrailingMark(rest, end)) {
    end = skipSpacesBack(rest, next);
  }
  return { lead: text.slice(0, start), core: rest.slice(0, end), trail: rest.slice(end) };
}

/**
 * The translation of a glossary entry, re-edged for a unit that matched it only
 * as a variant (`Save.` against the entry `Save → Kaydet`).
 *
 * Per side: where the entry's translation mirrors its source's own edge marks
 * (`Save:` → `Kaydet:`, or both bare), they are swapped for the unit's. Where it
 * does not (`Loading...` → `Yükleniyor…`) the mapping is ambiguous, so the
 * translation keeps what it has and the unit's marks are added only to a side
 * that has none. Case is not touched here; `carryCase` does that, and
 * `carryVariant` composes the two (every variant path calls that one).
 */
export function carryEdges(unitSource: string, entrySource: string, translation: string): string {
  const unit = splitEdges(unitSource);
  const entry = splitEdges(entrySource);
  const target = splitEdges(translation);
  const side = (mine: string, theirs: string, had: string): string =>
    had === theirs || had === '' ? mine : had;
  return side(unit.lead, entry.lead, target.lead) + target.core + side(unit.trail, entry.trail, target.trail);
}

const hasLowercase = (text: string): boolean => /\p{Ll}/u.test(text);
const letterCount = (text: string): number => (text.match(/\p{L}/gu) ?? []).length;

// What does not count when a text's case is read: printf placeholders, HTML tags
// and character entities.
const PROTECTED = /(%(?:\d+\$)?[sdfui@]|<[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);)/gu;

// Placeholders, tags and entities are not words: `SAVE %s` is still all caps.
const isAllCaps = (text: string): boolean => {
  const words = text.replace(PROTECTED, ' ');
  return letterCount(words) >= 2 && !hasLowercase(words);
};

/**
 * A translation core re-cased for a unit that matched its entry only by case.
 *
 * Works on cores (edge marks stripped). When the unit's source and the entry's
 * source are the same, the entry's own casing is what the owner approved and the
 * translation is returned untouched. Otherwise:
 * 1. A unit in ALL CAPS against an entry that is its own translation and at most
 *    three letters long (a unit or an acronym: `%d gb`) keeps the unit's spelling
 *    (`%d GB`). Any other ALL CAPS unit reads in sentence case (`SEARCH` is
 *    `Ara`, owner rule), so it goes by the next step.
 * 2. Otherwise only the first letter moves, only upwards, and only when both the
 *    unit and the translation start with a letter: a capitalised unit raises a
 *    lowercase translation (`i` to `İ`, `ı` to `I`). A lowercase unit never
 *    lowers one (owner rule, the global style guide: interface texts are in
 *    sentence case, so `social` reads `Sosyal`).
 * Interior words keep the entry translation's casing (Turkish sentence case).
 */
export function carryCase(unitSource: string, entrySource: string, translation: string): string {
  const unit = splitEdges(unitSource).core;
  const entry = splitEdges(entrySource).core;
  if (unit === entry) return translation;
  const { lead, core, trail } = splitEdges(translation);
  if (core === '' || isDateFormat(core)) return translation;

  if (
    isAllCaps(unit) &&
    core.toLowerCase() === entry.toLowerCase() &&
    letterCount(core.replace(PROTECTED, ' ')) <= 3
  ) {
    return lead + unit + trail;
  }

  const first = /^\p{L}/u.exec(core)?.[0];
  if (first === undefined || !/^\p{L}/u.test(unit)) return translation;
  const rest = core.slice(first.length);
  const unitUpper = /^\p{Lu}/u.test(unit);
  // A word written with a capital after its first letter (`iOS`, `eBay`) is a
  // name spelled that way on purpose; raising it would give `İOS`.
  const mixedName = /^\p{Ll}[^\s]*\p{Lu}/u.test(core);
  if (unitUpper && /\p{Ll}/u.test(first)) {
    return mixedName ? translation : lead + first.toLocaleUpperCase('tr') + rest + trail;
  }
  return translation;
}

/** `carryEdges` then `carryCase`: what every variant match writes or compares with. */
export function carryVariant(unitSource: string, entrySource: string, translation: string): string {
  return carryCase(unitSource, entrySource, carryEdges(unitSource, entrySource, translation));
}

// Words that only ever join two other pieces, so they are never a sentence start.
const CONJUNCTION = /^(?:ve|veya|ile|ya da)$/u;

/**
 * A Sözlük translation as an interface text: its first letter raised (owner
 * rule, the global style guide's sentence case), however the row is stored and
 * however the unit is cased (`social → sosyal` writes `Sosyal`). Only the first
 * letter moves, behind any edge marks (`#sosyal`, `sosyal...`). Left alone: what does not
 * start with a lowercase letter (a placeholder, a tag), text opened by a bracket
 * or an ellipsis, a one-letter first word (date formats, units),
 * a name spelled with an inner capital (`bbPress`), an address, a conjunction,
 * and a short text that is its own translation (`px`). Leading tags are stepped
 * over, and every further sentence in the text starts with a capital too.
 */
export function sentenceStart(source: string, translation: string): string {
  const tags = /^(?:<[^>]*>\s*)+/u.exec(translation)?.[0] ?? '';
  return laterSentences(tags + firstLetter(source, translation.slice(tags.length)));
}

// A full stop after one of these, a number (`3. taraf`) or a placeholder does not end a sentence.
const SHORTENED = /(?:^|[\s(])(?:vb|vs|örn|bkz|no|dr|yak|maks|min|sn|dk|st|sa|tel|yy)$|[\p{N}%]$|%(?:\d+\$)?[sdfui@]$/iu;
const LATER_SENTENCE = /([.!?])(["”’)]*(?:<[^>]*>)*\s+(?:<[^>]*>\s*)*)(\p{Ll}\p{L}\S*)/gu;
// `Hata: Geçersiz adres.`: a whole sentence behind a label.
const LABELLED_SENTENCE = /^([^:%]{1,40}:(?:<[^>]*>)*\s+(?:<[^>]*>\s*)*)(\p{Ll}\p{L}\S*)(?=\s.*[.!?](?:<[^>]*>)*$)/u;

const raiseWord = (word: string): string =>
  /\p{Lu}/u.test(word) || /[.:@/]\p{L}/u.test(word) ? word : word[0]!.toLocaleUpperCase('tr') + word.slice(1);

function laterSentences(text: string): string {
  return text
    .replace(LATER_SENTENCE, (all, mark: string, between: string, word: string, at: number) =>
      mark === '.' && (text[at - 1] === '.' || SHORTENED.test(text.slice(0, at))) ? all : mark + between + raiseWord(word),
    )
    .replace(LABELLED_SENTENCE, (_all, label: string, word: string) => label + raiseWord(word));
}

function firstLetter(source: string, translation: string): string {
  const { lead, core, trail } = splitEdges(translation);
  // An opening bracket or an ellipsis means the text sits inside another one.
  if (/[([{…]|\.\.|&hellip;|&#8230;/u.test(lead)) return translation;
  const word = /^[^\s<]+/u.exec(core)?.[0] ?? '';
  if (!/^\p{Ll}-?\p{L}/u.test(word)) return translation;
  if (/\p{Lu}/u.test(word) || /[.:@/]\S/u.test(word) || CONJUNCTION.test(core)) return translation;
  if (core === splitEdges(source).core && core.length <= 3) return translation;
  return lead + core[0]!.toLocaleUpperCase('tr') + core.slice(1) + trail;
}

// ---------------------------------------------------------------------------
// Skeleton: a string made only of printf placeholders and separators.
// ---------------------------------------------------------------------------

const PLACEHOLDER = '%(?:\\d+\\$)?[sdfui@]';
const SAFE_ENTITY = '&(?:#8211|#8212|ndash|mdash|rarr|middot|#8220|#8221|quot|nbsp);';
const SKELETON_TOKEN = new RegExp(`(${PLACEHOLDER})|${SAFE_ENTITY}`, 'gu');
// Whitespace, dashes, the slash/bar/colon/comma/dot family, brackets, straight
// and typographic quotes, middle dots, arrows and `@`. Anything else (letters,
// digits, `%`, `#`, `$`, `&`, `×`, `<`, `>`, braces, `+`, `=`) is not safe.
const SAFE_SEPARATORS = /^[\s\p{Pd}−/|:,.()[\]"'‘’“”«»·•→@]*$/u;
const PLACEHOLDER_ONLY = new RegExp(PLACEHOLDER, 'gu');

/** The printf placeholders of a text, in order. */
export function placeholdersOf(text: string): string[] {
  return text.match(PLACEHOLDER_ONLY) ?? [];
}

/**
 * The placeholder sequence of a "skeleton-safe" text (`%s / %d` -> `%s %d`), or
 * null. Safe means at least one placeholder and nothing else but safe
 * separators; `%%`, a bare `%`, `#`, `$`, letters, digits and the like make the
 * meaning of the surrounding text uncertain, so they are never guessed.
 */
export function skeletonOf(text: string): string | null {
  const found: string[] = [];
  const rest = text.replace(SKELETON_TOKEN, (_match, placeholder: string | undefined) => {
    if (placeholder !== undefined) found.push(placeholder);
    return ' ';
  });
  if (found.length === 0 || !SAFE_SEPARATORS.test(rest)) return null;
  return found.join(' ');
}

/** A separate lookup key for skeleton matching; null for plural units and unsafe texts. */
export function sourceSkeletonHash(msgid: string, msgidPlural?: string | null): string | null {
  if (msgidPlural != null) return null;
  const skeleton = skeletonOf(msgid);
  return skeleton === null ? null : sourceHash(`skeleton:${skeleton}`, '');
}

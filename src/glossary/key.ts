import { createHash } from 'node:crypto';
import { DEFAULT_BRANDS } from '../quality/brands.ts';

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

// Only the supported surrounding marks are removed. Technical characters such
// as #, _, / and & and all interior characters retain their meaning.
const EDGE_MARKS = /^[\s.,:!?…\p{Pd}−()[\]'"`‘’‚‛“”„‟«»‹›]+|[\s.,:!?…\p{Pd}−()[\]'"`‘’‚‛“”„‟«»‹›]+$/gu;

export function variantText(text: string): string {
  return text.replace(EDGE_MARKS, '').toLowerCase();
}

/** A separate lookup key; it never replaces the source's exact identity. */
export function sourceVariantHash(msgid: string, msgidPlural?: string | null): string | null {
  const singular = variantText(msgid);
  const plural = msgidPlural == null ? '' : variantText(msgidPlural);
  if (!singular || (msgidPlural != null && !plural)) return null;
  return sourceHash(singular, plural);
}

const MARKS = '.,:!?…\\p{Pd}−()[\\]\'"`‘’‚‛“”„‟«»‹›';
// The whitespace between a mark and the core belongs to the edge (`— Select —`),
// so it travels with the marks; whitespace outside the marks is left to `affixes`.
const LEADING_MARKS = new RegExp(`^(?:[${MARKS}]\\s*)+`, 'u');
const TRAILING_MARKS = new RegExp(`(?:\\s*[${MARKS}])+$`, 'u');

/** A string's own edge punctuation (with the spaces between it and the core) and what lies between. */
export function splitEdges(text: string): { lead: string; core: string; trail: string } {
  const lead = LEADING_MARKS.exec(text)?.[0] ?? '';
  const rest = text.slice(lead.length);
  const trail = TRAILING_MARKS.exec(rest)?.[0] ?? '';
  return { lead, core: rest.slice(0, rest.length - trail.length), trail };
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

// Text that must keep its bytes when a translation is upper-cased: printf
// placeholders, HTML tags and character entities.
const PROTECTED = /(%(?:\d+\$)?[sdfui@]|<[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);)/gu;

// Placeholders, tags and entities are not words: `SAVE %s` is still all caps.
const isAllCaps = (text: string): boolean => {
  const words = text.replace(PROTECTED, ' ');
  return letterCount(words) >= 2 && !hasLowercase(words);
};

function upperOutsideMarkup(text: string): string {
  return text
    .split(PROTECTED)
    .map((piece, index) => (index % 2 === 1 ? piece : piece.toLocaleUpperCase('tr')))
    .join('');
}

const FIRST_WORD = /^\p{L}[\p{L}\p{M}\p{N}]*/u;

// A brand counts when the translation starts with it, spelled exactly, at a word edge.
function startsWithBrand(text: string): boolean {
  return DEFAULT_BRANDS.some((brand) => text.startsWith(brand) && !/^[\p{L}\p{N}]/u.test(text.slice(brand.length)));
}

/** A first word that is a name or an acronym (`WordPress`, `URL`, `iOS`, an untranslated brand) and must not be lowered. */
function looksLikeName(translation: string, entrySource: string): boolean {
  const word = FIRST_WORD.exec(translation)?.[0];
  if (!word) return false;
  if (/\p{Lu}/u.test(word.slice(1))) return true;
  if (FIRST_WORD.exec(entrySource)?.[0] === word) return true;
  return startsWithBrand(translation);
}

/**
 * A translation core re-cased for a unit that matched its entry only by case.
 *
 * Works on cores (edge marks stripped). When the unit's source and the entry's
 * source are the same, the entry's own casing is what the owner approved and the
 * translation is returned untouched. Otherwise:
 * 1. A unit in ALL CAPS (two letters or more) against an entry that is not
 *    upper-cases the whole translation (Turkish rules), except placeholders,
 *    tags and entities.
 * 2. Otherwise only the first letter moves, and only when both the unit and the
 *    translation start with a letter. A capitalised unit raises a lowercase
 *    translation (`i` to `İ`, `ı` to `I`). A lowercase unit lowers a capitalised
 *    translation only when the entry's source was capitalised too (so the
 *    translation's capital mirrored it) and the translation's first word is not
 *    a name: no capital after its first letter, not byte-equal to the entry
 *    source's first word, not a brand from `src/quality/brands.ts`.
 * Interior words keep the entry translation's casing (Turkish sentence case).
 */
export function carryCase(unitSource: string, entrySource: string, translation: string): string {
  const unit = splitEdges(unitSource).core;
  const entry = splitEdges(entrySource).core;
  if (unit === entry) return translation;
  const { lead, core, trail } = splitEdges(translation);
  if (core === '') return translation;

  if (isAllCaps(unit) && !isAllCaps(entry)) return lead + upperOutsideMarkup(core) + trail;

  const first = /^\p{L}/u.exec(core)?.[0];
  if (first === undefined || !/^\p{L}/u.test(unit)) return translation;
  const rest = core.slice(first.length);
  const unitUpper = /^\p{Lu}/u.test(unit);
  const unitLower = /^\p{Ll}/u.test(unit);
  // A word written with a capital after its first letter (`iOS`, `eBay`) is a
  // name spelled that way on purpose; raising it would give `İOS`.
  const mixedName = /^\p{Ll}[^\s]*\p{Lu}/u.test(core);
  if (unitUpper && /\p{Ll}/u.test(first)) {
    return mixedName ? translation : lead + first.toLocaleUpperCase('tr') + rest + trail;
  }
  if (
    unitLower &&
    /\p{Lu}/u.test(first) &&
    /^\p{Lu}/u.test(entry) &&
    !looksLikeName(core, entry)
  ) {
    return lead + first.toLocaleLowerCase('tr') + rest + trail;
  }
  return translation;
}

/** `carryEdges` then `carryCase`: what every variant match writes or compares with. */
export function carryVariant(unitSource: string, entrySource: string, translation: string): string {
  return carryCase(unitSource, entrySource, carryEdges(unitSource, entrySource, translation));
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

import { createHash } from 'node:crypto';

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
 * that has none. Case is not carried over: Turkish sentence case is a
 * style-guide rule, not a mechanical one.
 */
export function carryEdges(unitSource: string, entrySource: string, translation: string): string {
  const unit = splitEdges(unitSource);
  const entry = splitEdges(entrySource);
  const target = splitEdges(translation);
  const side = (mine: string, theirs: string, had: string): string =>
    had === theirs || had === '' ? mine : had;
  return side(unit.lead, entry.lead, target.lead) + target.core + side(unit.trail, entry.trail, target.trail);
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

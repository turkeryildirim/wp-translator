import type { TranslationUnit } from '../po/types.ts';
import { DEFAULT_BRANDS, checkBrandRules } from './brands.ts';

export type CheckRule =
  | 'empty'
  | 'printf-placeholders'
  | 'brace-placeholders'
  | 'html-tags'
  | 'plural-missing'
  | 'leading-whitespace'
  | 'trailing-whitespace'
  | 'suffix-on-placeholder'
  | 'number-plural-noun'
  | 'brand-casing'
  | 'brand-apostrophe'
  | 'newline-count'
  | 'url-mismatch'
  // Non-blocking: returned by `checkWarnings` only, never by `checkTranslation`.
  | 'terminal-punctuation'
  | 'ellipsis-char'
  | 'same-as-source'
  | 'double-space';

/** Rules that only `checkWarnings` returns. They never block an approval. */
export const WARNING_RULES: ReadonlySet<CheckRule> = new Set<CheckRule>([
  'terminal-punctuation',
  'ellipsis-char',
  'same-as-source',
  'double-space',
  'newline-count',
]);

/**
 * Version of the BLOCKING rules. The stored `translation_units.blocked` column is
 * a cache of `checkTranslation`; bump this whenever a rule is added, removed or
 * changes what it rejects, so the next start recomputes the column once
 * (`recomputeBlockedIfRulesChanged` in src/server/review.ts). Warnings
 * (`WARNING_RULES`) never affect `blocked` and do not need a bump.
 */
export const QUALITY_RULES_VERSION = '5';

export interface CheckFailure {
  rule: CheckRule;
  /** Plain language, stating what differs rather than naming a rule. */
  message: string;
}

/**
 * Printf argument token (excluding literal %%): optional `N$` position, flags
 * (`-+0#`, a space flag only when a width or precision follows so that
 * "100% sure" is not a placeholder, and `'c` padding with a non-letter pad
 * character so "50%'lik" is not either), width, `.precision`, length modifier
 * and conversion (`%s`, `%d`, `%1$s`, `%05.2f`, `%-10s`, `%@`, `%ld`).
 */
const PRINTF_TOKEN =
  /%(?:(?<pos>\d+)\$)?(?<flags>(?:[-+0#]|'[^\p{L}\p{N}\s%]| (?=[\d.*]))*)(?<width>\d+|\*)?(?:\.(?<prec>\d+|\*))?(?<len>hh|h|ll|l|L|z|j|t)?(?<conv>[@sdifuxXgGc])/gu;

/** `{count}`, `%(name)s` — common in JavaScript-side and Python-influenced strings. */
const BRACE = /\{[a-zA-Z_][\w.]*\}|%\([a-zA-Z_]\w*\)[sdf]/g;

/** Opening, closing and self-closing tags. */
const HTML_TAG = /<\/?[a-zA-Z][^<>]*>/g;

/**
 * Attributes whose *value* is text the reader sees, so translating it is correct.
 * Their presence is still compared; every other attribute is compared in full,
 * because a placeholder inside one must survive exactly.
 */
const TRANSLATABLE_ATTRIBUTES = new Set([
  'title',
  'alt',
  'aria-label',
  'aria-description',
  'aria-placeholder',
  'aria-roledescription',
  'placeholder',
  'label',
  'data-title',
  'data-tooltip',
]);

const ATTRIBUTE = /([a-zA-Z_:][-\w:.]*)\s*=\s*("[^"]*"|'[^']*'|[^\s"'>]+)/g;

/** Placeholder taking Turkish apostrophe suffix (e.g. %s'in, %1$s'e, {user}'ın). */
const PLACEHOLDER_SUFFIX =
  /(?:%(?:\d+\$)?(?:ll|l|z|h)?[@sdifuxXgGc]|\{[a-zA-Z_][\w.]*\}|%\([a-zA-Z_]\w*\)[sdf])['’][a-zA-ZçğıöşüÇĞİÖŞÜ\p{L}]+/gu;

/** Root words ending in -ler/-lar protected from number-plural-noun rule. */
const NUMBER_PLURAL_EXCEPTIONS = new Set([
  'dolar',
  'popüler',
  'kiler',
  'çalar',
  'modüler',
  'seküler',
  'sirküler',
  'skaler',
  'skalar',
  'polar',
  'solar',
  'molar',
  'nükleer',
  'fular',
  'radar',
  'controller',
  'handler',
  'crawler',
  'installer',
  'mailer',
  'scheduler',
  'bundler',
  'profiler',
]);

/**
 * Check a translation against its source.
 *
 * Failures are blocking: a unit cannot be approved without a recorded override.
 * Formatting-only line-break differences are reported by checkWarnings instead.
 * Only strings carrying technical structure can fail; for plain prose this
 * returns nothing, because there is nothing malformed to find.
 */
export function checkTranslation(unit: TranslationUnit): CheckFailure[] {
  const failures: CheckFailure[] = [];
  const translation = unit.msgstr;

  if (!translation) {
    return [{ rule: 'empty', message: 'The translation is empty.' }];
  }

  // Turkish has no separate form for one: msgstr[0] serves n = 0 and n = 1, so
  // for a plural unit it may carry the placeholders of either source form
  // (`One comment` / `%d comments` → `%d yorum`). Only when it fits neither is
  // the singular's own mismatch reported.
  for (const compare of [printfFailures, braceFailures]) {
    const own = compare(unit.msgid, translation);
    const viaPlural = own.length > 0 && unit.msgidPlural ? compare(unit.msgidPlural, translation) : own;
    if (viaPlural.length > 0) failures.push(...own);
  }
  compareTags(unit.msgid, translation, failures);
  compareUrls(unit.msgid, translation, failures);
  compareEdgeWhitespace(unit.msgid, translation, failures);
  checkSuffixOnPlaceholder(translation, failures);
  checkNumberPluralNoun(translation, failures);
  failures.push(...checkBrandRules(unit.msgid, translation));

  if (unit.msgidPlural && !unit.msgstrPlural) {
    failures.push({
      rule: 'plural-missing',
      message: 'The source has singular and plural forms. The translation has only one.',
    });
  }

  if (unit.msgidPlural && unit.msgstrPlural) {
    failures.push(...printfFailures(unit.msgidPlural, unit.msgstrPlural));
    failures.push(...braceFailures(unit.msgidPlural, unit.msgstrPlural));
    compareTags(unit.msgidPlural, unit.msgstrPlural, failures);
    compareUrls(unit.msgidPlural, unit.msgstrPlural, failures);
    compareEdgeWhitespace(unit.msgidPlural, unit.msgstrPlural, failures);
  }

  if (unit.msgstrPlural) {
    checkSuffixOnPlaceholder(unit.msgstrPlural, failures);
    checkNumberPluralNoun(unit.msgstrPlural, failures);
    failures.push(...checkBrandRules(unit.msgidPlural ?? unit.msgid, unit.msgstrPlural));
  }

  // Deduplicate failures so plural strings or multiple rules don't produce duplicate cards
  const seen = new Set<string>();
  return failures.filter((f) => {
    const key = `${f.rule}:${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** `http(s)://…` (including a bare scheme like `https://`) and `www.…` outside tags; trailing sentence punctuation and a Turkish suffix are not part of it. */
const URL_PATTERN = /(?:https?:\/\/[^\s<>"'’”)\]]*|www\.[^\s<>"'’”)\]]+)/gi;

/**
 * URLs as a set. Inside tags (`href`, `src`) they are already compared by
 * html-tags, so tags are blanked first and each URL is counted once.
 */
function urlsOutsideTags(text: string): Set<string> {
  const bare = text.replace(new RegExp(HTML_TAG.source, HTML_TAG.flags), ' ');
  const urls = new Set<string>();
  for (const [match] of bare.matchAll(new RegExp(URL_PATTERN.source, URL_PATTERN.flags))) {
    urls.add(match.replace(/[.,;:!?…]+$/, ''));
  }
  return urls;
}

/**
 * Subdomains of wordpress.org that are not locales (`api.wordpress.org` is a
 * different service from `wordpress.org`, not a translation of it).
 */
const NON_LOCALE_HOSTS = new Set(['api', 'www', 'dev', 'svn', 'cdn', 'ps', 'wiki']);

/** `tr.wordpress.org`, `en-gb.wordpress.org`: a locale subdomain, at the start of an http(s) URL. */
const LOCALISED_WORDPRESS_ORG =
  /^(https?:\/\/)(?:([a-z]{2,3}(?:-[a-z0-9]{2,8})?)\.)?wordpress\.org(?=[/?#:]|$)/i;

/**
 * What two URLs are compared by. A locale subdomain on wordpress.org and a
 * trailing slash do not make a different address: translators point readers to
 * the localised page (`tr.wordpress.org/support/`) on purpose. Anything else,
 * path and query included, stays exact.
 */
function urlKey(url: string): string {
  let key = url;
  const match = LOCALISED_WORDPRESS_ORG.exec(url);
  if (match && (match[2] === undefined || !NON_LOCALE_HOSTS.has(match[2].toLowerCase()))) {
    key = `${match[1]!.toLowerCase()}wordpress.org${url.slice(match[0].length)}`;
  }
  // Scheme and host are case-insensitive; path and query are not. A printf
  // placeholder inside a URL is the same argument written `%s` or `%1$s`.
  key = key.replace(/^(?:https?:\/\/)?[^/?#]*/i, (head) => head.toLowerCase());
  return key.replace(/%\d+\$/g, '%').replace(/\/+$/, '');
}

function compareUrls(source: string, translation: string, failures: CheckFailure[]): void {
  const keyed = (urls: Set<string>): Map<string, string> => new Map([...urls].map((url) => [urlKey(url), url]));
  const inSource = keyed(urlsOutsideTags(source));
  const inTranslation = keyed(urlsOutsideTags(translation));
  const differences: string[] = [];
  for (const [key, url] of inSource) {
    if (!inTranslation.has(key)) differences.push(`the source has ${url}, the translation does not`);
  }
  for (const [key, url] of inTranslation) {
    if (!inSource.has(key)) differences.push(`the translation has ${url}, the source does not`);
  }
  if (differences.length === 0) return;

  failures.push({ rule: 'url-mismatch', message: `URLs differ: ${differences.join('; ')}.` });
}

/**
 * Findings that deserve a look but never block an approval.
 *
 * Kept apart from `checkTranslation`, whose callers treat every failure as
 * blocking: a stylistic observation must not mark a row as blocked.
 */
export function checkWarnings(unit: TranslationUnit): CheckFailure[] {
  const translation = unit.msgstr;
  if (!translation) return [];

  const warnings: CheckFailure[] = [];
  warnPair(unit.msgid, translation, warnings);
  if (unit.msgidPlural && unit.msgstrPlural) warnPair(unit.msgidPlural, unit.msgstrPlural, warnings);

  const seen = new Set<string>();
  return warnings.filter((w) => {
    const key = `${w.rule}:${w.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function warnPair(source: string, translation: string, warnings: CheckFailure[]): void {
  const count = (text: string): number => text.split('\n').length - 1;
  const sourceNewlines = count(source);
  const translationNewlines = count(translation);
  if (sourceNewlines !== translationNewlines) {
    warnings.push({
      rule: 'newline-count',
      message: `The number of line breaks differs: ${sourceNewlines} in the source, ${translationNewlines} in the translation.`,
    });
  }

  const sourceMark = terminalMark(source);
  const translationMark = terminalMark(translation);
  if (sourceMark !== translationMark) {
    warnings.push({
      rule: 'terminal-punctuation',
      message: `The source ends ${describeMark(sourceMark)}, the translation ends ${describeMark(translationMark)}.`,
    });
  }

  if (/…|\.\.\./.test(source) && /(?<!\.)\.{3}(?!\.)/.test(translation)) {
    warnings.push({
      rule: 'ellipsis-char',
      message: 'The translation uses three dots ("..."); the style guide wants the ellipsis character "…".',
    });
  }

  if (translation === source && hasProse(source)) {
    warnings.push({
      rule: 'same-as-source',
      message: 'The translation is identical to the source.',
    });
  }

  if (/ {2,}/.test(translation.trim()) && !/ {2,}/.test(source.trim())) {
    warnings.push({
      rule: 'double-space',
      message: 'The translation has a run of spaces that the source does not.',
    });
  }
}

/** `.`, `:`, `?`, `!` or `…` (`...` counts as `…`), or null. Closing quotes, brackets and tags are looked through. */
function terminalMark(text: string): string | null {
  const bare = text
    .replace(new RegExp(HTML_TAG.source, HTML_TAG.flags), '')
    .replace(/[\s)\]"'”’»]+$/u, '')
    .replace(/\.\.\.$/, '…');
  const last = bare.slice(-1);
  return '.:?!…'.includes(last) && last !== '' ? last : null;
}

const describeMark = (mark: string | null): string => (mark ? `with "${mark}"` : 'without a closing mark');

/** Placeholders, URLs, tags and entities are not prose; what is left is checked for words. */
function hasProse(source: string): boolean {
  const bare = source
    .replace(new RegExp(HTML_TAG.source, HTML_TAG.flags), ' ')
    .replace(/&[#\w]+;/g, ' ')
    .replace(/https?:\/\/\S+|www\.\S+/gi, ' ')
    .replace(/[\w.+-]+@[\w.-]+\.\w{2,}/g, ' ')
    .replace(/%%/g, ' ')
    .replace(new RegExp(PRINTF_TOKEN.source, PRINTF_TOKEN.flags), ' ')
    .replace(new RegExp(BRACE.source, BRACE.flags), ' ');

  const words = bare.match(/[\p{L}][\p{L}\p{N}_'’-]*/gu) ?? [];
  if (words.filter((w) => /^\p{L}+$/u.test(w) || /^[\p{L}'’-]+$/u.test(w)).length < 2) return false;

  const brandWords = new Set(DEFAULT_BRANDS.flatMap((b) => b.toLowerCase().split(/\s+/)));
  const real = words.filter((word) => {
    if (brandWords.has(word.toLowerCase())) return false;
    // Code-like: identifiers, camelCase, acronyms.
    if (/[_\d]/.test(word)) return false;
    if (/\p{Ll}\p{Lu}/u.test(word)) return false;
    if (word.length >= 2 && word === word.toUpperCase()) return false;
    return true;
  });
  return real.length > 0;
}

function checkSuffixOnPlaceholder(translation: string, failures: CheckFailure[]): void {
  const sanitized = translation.replace(/%%/g, '\0\0');
  const matches = sanitized.match(PLACEHOLDER_SUFFIX);
  if (!matches) return;

  for (const match of new Set(matches)) {
    failures.push({
      rule: 'suffix-on-placeholder',
      message: `Placeholders should not take suffixes with apostrophes: "${match}".`,
    });
  }
}

function checkNumberPluralNoun(translation: string, failures: CheckFailure[]): void {
  const sanitized = translation.replace(/%%/g, '\0\0');
  // `#%d` is an identifier (`Rezervasyon #%d ayrıntıları`), not a count.
  const pattern = /(?<!#)(%(?:\d+\$)?(?:ll|l|z|h)?[du])\s+(?:<[^>]+>\s*)*([a-zA-ZçğıöşüÇĞİÖŞÜ\p{L}]+)/gu;

  for (const match of sanitized.matchAll(pattern)) {
    const placeholder = match[1]!;
    const rawWord = match[2]!;
    const lowerWord = rawWord.toLocaleLowerCase('tr-TR');
    const stem = lowerWord.replace(/(?:dan|den|da|de|ın|in|un|ün|la|le|[ıieauü])$/i, '');

    if (NUMBER_PLURAL_EXCEPTIONS.has(lowerWord) || NUMBER_PLURAL_EXCEPTIONS.has(stem)) {
      continue;
    }

    if (/(?:ler|lar)(?:[ıiea]|da|de|dan|den)?$/i.test(lowerWord)) {
      failures.push({
        rule: 'number-plural-noun',
        message: `Nouns following a number placeholder must be singular: "${placeholder} ${rawWord}".`,
      });
    }
  }
}

interface PrintfToken {
  /** The argument it formats: its `N$` position, or its place among the implicit ones. */
  index: number;
  explicit: boolean;
  /** Everything but the position: flags, width, precision, length, conversion. */
  spec: string;
}

/**
 * `rawIn` is the set of literal token texts the other side (the source) holds.
 * A width-only token (`%5s`, `%10d`: no position, flags or precision) is also
 * what Turkish "percent + number + suffix" text looks like (`%50si`, `%20den`,
 * `%5i`), so in a translation it counts only when the source has the identical
 * token; in the source it always counts. Pass `undefined` for the source side.
 */
function extractPrintfPlaceholders(
  text: string,
  rawIn?: ReadonlySet<string>,
): { tokens: PrintfToken[]; percentCount: number; raws: Set<string>; /** A `%` that belongs to no token. */ stray: boolean } {
  const percentMatches = text.match(/%%/g);
  const percentCount = percentMatches ? percentMatches.length : 0;
  const sanitized = text.replace(/%%/g, '\0\0');

  const tokens: PrintfToken[] = [];
  let rest = sanitized;
  const raws = new Set<string>();
  let implicitIndex = 1;

  for (const m of sanitized.matchAll(new RegExp(PRINTF_TOKEN.source, PRINTF_TOKEN.flags))) {
    const g = m.groups ?? {};
    raws.add(m[0]);
    const widthOnly =
      g.pos === undefined && !g.flags && g.prec === undefined && g.width !== undefined && g.width !== '*';
    if (widthOnly && rawIn && !rawIn.has(m[0])) continue;
    rest = rest.replace(m[0], '');
    const explicit = g.pos !== undefined;
    const flags = [...(g.flags ?? '').matchAll(/'.|./gu)].map((f) => f[0]).sort().join('');
    const precision = g.prec !== undefined ? `.${g.prec}` : '';
    const spec = `${flags}${g.width ?? ''}${precision}${g.len ?? ''}${g.conv ?? ''}`;
    tokens.push({ index: explicit ? parseInt(g.pos!, 10) : implicitIndex++, explicit, spec });
  }

  return { tokens, percentCount, raws, stray: rest.includes('%') };
}

/** `%2$s`-style rendering of an argument, for messages. */
const describeArgument = (key: string): string => {
  const [index, spec] = key.split('\u0000');
  return `%${index}$${spec}`;
};

function countArguments(tokens: readonly PrintfToken[], asSet: boolean): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of tokens) {
    const key = `${t.index}\u0000${t.spec}`;
    counts.set(key, asSet ? 1 : (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Printf placeholders are compared by the argument they stand for, never by
 * where they sit: every token resolves to (argument index, spec), where
 * implicit tokens number 1..n in order of appearance and the spec is everything
 * but the position (flags, width, precision, length, conversion).
 *
 * The translation must use the same (index, spec) pairs as the source. Counts
 * must match too, unless the translation is fully positional (`%1$s`): there
 * an argument is named explicitly, so using it twice or once is the
 * translator's choice and set equality suffices. Turkish reorders arguments
 * constantly, so there is no ordering rule: `%s … %d` → `%1$s … %2$d` and
 * `%2$s … %1$s` both pass; swapping the types of arguments, dropping one or
 * naming one the source lacks does not. Mixing numbered and unnumbered
 * tokens in the translation is a failure of its own.
 */
function printfFailures(source: string, translation: string): CheckFailure[] {
  const src = extractPrintfPlaceholders(source);
  const trans = extractPrintfPlaceholders(translation, src.raws);
  const differences: string[] = [];

  // 1. Literal %% comparison
  if (src.percentCount !== trans.percentCount) {
    if (trans.percentCount === 0) differences.push('the source has %%, the translation has none');
    else if (src.percentCount === 0) differences.push('the translation has %%, the source has none');
    else differences.push(`%% appears ${src.percentCount}× in the source and ${trans.percentCount}× in the translation`);
  }

  // A source with `%%` is formatted by printf, where a lone `%` breaks the text
  // and translate.wordpress.org refuses it: `30%%` is `%%30`, never `%30%%`.
  if (src.percentCount > 0 && trans.stray && !src.stray) {
    differences.push('the translation has a single %, which must be written %% (a percentage is %%30, not %30%%)');
  }

  // 2. Mixed numbered and unnumbered tokens (unless the source does it itself).
  const mixes = (tokens: readonly PrintfToken[]): boolean =>
    tokens.some((t) => t.explicit) && tokens.some((t) => !t.explicit);
  if (mixes(trans.tokens) && !mixes(src.tokens)) {
    differences.push('the translation mixes numbered (%1$s) and unnumbered (%s) placeholders');
  }

  // 3. Argument identity.
  const fullyPositional = trans.tokens.length > 0 && trans.tokens.every((t) => t.explicit);
  differences.push(
    ...describeDifferences(
      countArguments(src.tokens, fullyPositional),
      countArguments(trans.tokens, fullyPositional),
      describeArgument,
    ),
  );

  if (differences.length === 0) return [];
  return [{ rule: 'printf-placeholders', message: `Placeholders differ: ${differences.join('; ')}.` }];
}

function braceFailures(source: string, translation: string): CheckFailure[] {
  const differences = describeDifferences(countMatches(source, BRACE), countMatches(translation, BRACE));
  if (differences.length === 0) return [];
  return [{ rule: 'brace-placeholders', message: `Placeholders differ: ${differences.join('; ')}.` }];
}

function compareTags(source: string, translation: string, failures: CheckFailure[]): void {
  const inSource = countTags(source);
  const inTranslation = countTags(translation);
  const differences = describeDifferences(inSource, inTranslation);
  if (differences.length === 0) return;

  failures.push({ rule: 'html-tags', message: `HTML differs: ${differences.join('; ')}.` });
}

/** Tags keyed by name and attributes, with translatable attribute values blanked. */
function countTags(text: string): Map<string, number> {
  const counts = new Map<string, number>();

  for (const [tag] of text.matchAll(new RegExp(HTML_TAG.source, HTML_TAG.flags))) {
    const key = normaliseTag(tag);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

function normaliseTag(tag: string): string {
  const isInput = /^<input\b/i.test(tag);
  const isSubmitOrButton = isInput && /type=["']?(submit|button|reset)["']?/i.test(tag);
  const isButton = /^<button\b/i.test(tag);

  return tag.replace(new RegExp(ATTRIBUTE.source, ATTRIBUTE.flags), (whole, name: string) => {
    const lower = name.toLowerCase();
    if (lower === 'value') {
      if (isSubmitOrButton || isButton) {
        return `${name}="…"`;
      }
      return whole;
    }
    return TRANSLATABLE_ATTRIBUTES.has(lower) ? `${name}="…"` : whole;
  });
}

/**
 * Source strings with no Turkish equivalent that GlotPress represents as a
 * single ASCII space (an empty `msgstr` is treated as untranslated there).
 */
const SPACE_TRANSLATION_EXCEPTIONS: ReadonlySet<string> = new Set(['the']);

function compareEdgeWhitespace(
  source: string,
  translation: string,
  failures: CheckFailure[],
): void {
  if (SPACE_TRANSLATION_EXCEPTIONS.has(source) && translation === ' ') return;

  const leading = (text: string) => /^\s*/.exec(text)![0];
  const trailing = (text: string) => /\s*$/.exec(text)![0];

  if (leading(source) !== leading(translation)) {
    failures.push({
      rule: 'leading-whitespace',
      message: 'The leading whitespace differs from the source.',
    });
  }
  if (trailing(source) !== trailing(translation)) {
    failures.push({
      rule: 'trailing-whitespace',
      message: 'The trailing whitespace differs from the source.',
    });
  }
}

/**
 * Tokens counted by identity, never by position.
 */
function countMatches(text: string, pattern: RegExp): Map<string, number> {
  const counts = new Map<string, number>();
  for (const [match] of text.matchAll(new RegExp(pattern.source, pattern.flags))) {
    counts.set(match, (counts.get(match) ?? 0) + 1);
  }
  return counts;
}

function describeDifferences(
  source: Map<string, number>,
  translation: Map<string, number>,
  show: (key: string) => string = (key) => key,
): string[] {
  const differences: string[] = [];
  for (const key of new Set([...source.keys(), ...translation.keys()])) {
    const token = show(key);
    const inSource = source.get(key) ?? 0;
    const inTranslation = translation.get(key) ?? 0;
    if (inSource === inTranslation) continue;

    if (inTranslation === 0) differences.push(`the source has ${token}, the translation has none`);
    else if (inSource === 0) differences.push(`the translation has ${token}, the source has none`);
    else differences.push(`${token} appears ${inSource}× in the source and ${inTranslation}× in the translation`);
  }
  return differences;
}

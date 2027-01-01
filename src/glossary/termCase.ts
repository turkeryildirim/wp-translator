/**
 * How a Sözlük row is stored (owner rule): in lowercase, so that every spelling
 * of a term is one row. Only what Turkish writes with a capital anywhere in a
 * sentence keeps it in the translation: names (`WordPress eklentileri`),
 * abbreviations (`API anahtarı`) and date formats. The capital a sentence starts
 * with is not stored; `sentenceStart` puts it on when the text is used.
 */
import { getAppSetting } from '../db/appSettings.ts';
import { fold } from '../db/fold.ts';
import type { Db } from '../db/open.ts';
import { DEFAULT_BRANDS } from '../quality/brands.ts';
import { affixes } from '../text/whitespace.ts';
import { bareEdges, bareTranslation, sourceHash } from './key.ts';

/**
 * The form a Sözlük source is stored and looked up in: lowercase and without edge
 * marks, so `Settings:` is the term `settings` (owner rule).
 */
export const termSource = (source: string): string => bareEdges(affixes(source).core).core.toLowerCase();

/** What the owner's brand list (Genel Ayarlar) holds until it is saved once. */
export const DEFAULT_BRAND_NAMES: readonly string[] = [
  'Amazon', 'Amex', 'Android', 'Apple', 'Apple Pay', 'Apple Podcasts', 'Abilities API', 'Audible', 'Automattic',
  'Bing', 'Black Friday', 'Chrome', 'Claude', 'Claude Code', 'Claude Desktop', 'Cloudflare', 'Creative Commons', 'Cursor', 'Discord',
  'Divi', 'Docker', 'Dropbox', 'Firefox', 'Flickr', 'Git', 'Google Pay', 'Gravatar', 'Inter', 'Klarna', 'LearnDash',
  'Lifter LMS', 'Linux', 'Make WordPress', 'Markdown', 'Mastercard', 'Microsoft', 'Mollie', 'Notion', 'Openverse',
  'Pinterest', 'Reddit', 'Rosetta', 'Safari', 'Shopify', 'Skype', 'Slack', 'Snapchat', 'Spotify', 'Subversion',
  'Telegram', 'Trello', 'Tumblr', 'Tutor LMS', 'Twitch', 'Viber', 'Vimeo', 'Visa', 'VS Code', 'Wi-Fi', 'Windows', 'Yahoo', 'Yandex', 'Zapier',
];

/** Turkish proper names, and translated names of products and institutions. Kept whatever the source says. */
const TURKISH_NAMES: readonly string[] = [
  'Türk', 'Türkçe', 'Türkiye', 'İstanbul', 'Ankara', 'İngiliz', 'İngilizce', 'Alman', 'Almanca', 'Fransız', 'Fransızca',
  'İspanyol', 'İspanyolca', 'İtalyan', 'İtalyanca', 'Rus', 'Rusça', 'Arap', 'Arapça', 'Japon', 'Japonca', 'Çince',
  'Portekizce', 'Müslüman', 'Hristiyan', 'Avrupa', 'Amerika', 'Türk Dil Kurumu',
  'Performans Ekibi', 'Görsel Önceliklendirici', 'Gömme İyileştirici',
];

/** Turkish abbreviations of an English one that is itself in capitals (`PM → ÖS`, but `MIN → dak`). */
const TURKISH_ABBREVIATIONS: ReadonlySet<string> = new Set(['ÖÖ', 'ÖS', 'SSS', 'KDV', 'TL', 'TC', 'YZ']);

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const whole = (names: readonly string[], flags: string): RegExp =>
  new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${[...names].sort((a, b) => b.length - a.length).map(escape).join('|')})(?![\\p{L}\\p{N}])`,
    flags,
  );
const TURKISH_NAME = whole(TURKISH_NAMES, 'gu');

const BUILT_IN_NAMES: readonly string[] = [...DEFAULT_BRANDS, ...DEFAULT_BRAND_NAMES];

export const BRAND_NAMES_KEY = 'brand_names';

/** The owner's brand list. `DEFAULT_BRANDS` always applies on top: the quality checks insist on those. */
export function brandNames(db: Db): string[] {
  const saved = getAppSetting(db, BRAND_NAMES_KEY);
  return saved === null ? [...DEFAULT_BRAND_NAMES] : saved.split('\n').filter(Boolean);
}

// Placeholders, tags, entities, addresses and shortcodes are code, not words.
const CODE = /%(?:\d+\$)?[sdfui@]|<[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);|https?:\/\/[^\s<>"']+|\{[^}]*\}|\[[a-z][^\]]*\]/gu;
const WORD = /[\p{L}\p{N}]+(?:[.\-][\p{L}\p{N}]+)*/gu;

/** Every letter stands alone: `j F Y`, `d.m.Y @ H:i`. Letters there are codes. */
export const isDateFormat = (text: string): boolean => {
  const runs = text.match(/\p{L}+/gu) ?? [];
  return runs.length > 1 && runs.every((run) => run.length === 1);
};

const letters = (text: string): string => text.replace(/[^\p{L}]/gu, '');

/** Lowercase by the word's language: an English word's `I` is not `ı`. */
function lowerWord(word: string, source: string): string {
  return word.includes('I') && !word.includes('İ') && source.toLowerCase().includes(word.toLowerCase())
    ? word.toLowerCase()
    : word.toLocaleLowerCase('tr');
}

const codeRanges = (text: string): [number, number][] =>
  [...text.matchAll(CODE)].map((match) => [match.index, match.index + match[0].length]);

/** Whole word, in any casing and with any of the four i's. */
const hasWord = (source: string, word: string): boolean => hasFolded(fold(source), fold(word));
const hasFolded = (text: string, wanted: string): boolean => {
  return text.includes(wanted) && new RegExp(`(?<![\\p{L}\\p{N}])${escape(wanted)}(?![\\p{L}\\p{N}])`, 'u').test(text);
};

const foldedNames = new Map<string, string>();
/** `fold` of a listed name, kept: every term is compared with the whole list. */
const foldedName = (name: string): string => {
  let folded = foldedNames.get(name);
  if (folded === undefined) foldedNames.set(name, (folded = fold(name)));
  return folded;
};

/** The translation with its names spelled as listed (`Wordpress` → `WordPress`), but not inside code or an address. */
function spellNames(translation: string, names: readonly string[]): string {
  if (names.length === 0) return translation;
  const anyCase = whole(names, '').source.replace(/[iİıI]/g, '[iİıI]');
  const spelling = new Map(names.map((name) => [fold(name), name]));
  const code = codeRanges(translation);
  return translation.replace(
    new RegExp(`(?<![@./-])${anyCase}(?![.@/-][\\p{L}\\p{N}])`, 'giu'),
    (found, at: number) =>
      code.some(([from, to]) => at >= from && at < to) ? found : (spelling.get(fold(found)) ?? found),
  );
}

/**
 * Spell newly listed names right in the rows Sözlük already has, which stored
 * them in lowercase. Nothing else in a row moves, so it cannot collide: the
 * unique key folds the translation. Returns how many rows changed.
 */
export function respellTerms(db: Db, added: readonly string[]): number {
  if (added.length === 0) return 0;
  const update = db.prepare(
    `UPDATE glossary_entries SET translation = ?, translation_plural = ?, updated_at = datetime('now') WHERE id = ?`,
  );
  const rows = db
    .prepare(
      `SELECT id, source_text AS source, source_plural AS sourcePlural, translation, translation_plural AS plural
         FROM glossary_entries WHERE pos IS NOT NULL`,
    )
    .all() as { id: number; source: string; sourcePlural: string | null; translation: string; plural: string | null }[];
  let changed = 0;
  for (const row of rows) {
    const present = added.filter((name) => hasWord(row.source, name) || hasWord(row.sourcePlural ?? '', name));
    const translation = spellNames(row.translation, present);
    const plural = row.plural && spellNames(row.plural, present);
    if (translation === row.translation && plural === row.plural) continue;
    update.run(translation, plural, row.id);
    changed += 1;
  }
  return changed;
}

/**
 * The form a Sözlük translation is stored in. Applying it twice changes nothing.
 *
 * `typed` is for the owner's own form, where a name no list holds can
 * be entered: a term that is its own translation stays as typed, and so does a
 * later word the source has too (`Acme Shop ayarları` for `Acme Shop settings`).
 */
export function termTranslation(source: string, written: string, typed = false, names = BUILT_IN_NAMES): string {
  const core = bareTranslation(affixes(source).core, affixes(written).core);
  if (isDateFormat(core) || (typed && core.toLowerCase() === termSource(source))) return core;
  // Only names the source has too (`Git`, but not `Go → Git`).
  const text = fold(source);
  const present = names.filter((name) => hasFolded(text, foldedName(name)));
  const translation = spellNames(core, present);
  const inSource = (word: string): boolean => hasWord(source, word);
  const kept = codeRanges(translation);
  for (const match of present.length > 0 ? translation.matchAll(whole(present, 'gu')) : []) {
    kept.push([match.index, match.index + match[0].length]);
  }
  for (const match of translation.matchAll(TURKISH_NAME)) kept.push([match.index, match.index + match[0].length]);

  const shouted = /\p{Lu}/u.test(source) && !/\p{Ll}/u.test(source.replace(CODE, ''));
  const words = translation.match(WORD) ?? [];
  return translation.replace(WORD, (word, at: number) => {
    if (kept.some(([from, to]) => at >= from && at < to)) return word;
    const text = letters(word);
    // A capital after the first letter: a name (`bbPress`) or an abbreviation.
    // Parts are read on their own, so `E-Ticaret` is neither.
    if (word.split(/[.-]/).some((part) => /^.+\p{Lu}/u.test(part))) {
      if (/\p{Ll}/u.test(text)) return word;
      return !shouted || inSource(word) || TURKISH_ABBREVIATIONS.has(text) ? word : lowerWord(word, source);
    }
    // `H1`, and a letter used as a name inside a longer text (`X (Twitter)`).
    if (text.length === 1 && words.length > 1 && (/\p{N}/u.test(word) || /\p{Lu}/u.test(text))) return word;
    // An English word's `I`: in lowercase it would come back as `İ` (`İmport`).
    if (text[0] === 'I' && inSource(word)) return word;
    if (typed && at > 0 && /^\p{Lu}/u.test(text) && inSource(word)) return word;
    return lowerWord(word, source);
  });
}

export interface TermText {
  source: string;
  sourcePlural?: string | null | undefined;
  translation: string;
  translationPlural?: string | null | undefined;
}

export interface StoredTerm {
  hash: string;
  source: string;
  sourcePlural: string | null;
  translation: string;
  translationPlural: string | null;
}

/**
 * The one way into Sözlük: every path that writes a row stores this form.
 * `typed`: see `termTranslation`.
 */
export function storedTerm(db: Db, term: TermText, typed = false): StoredTerm {
  const names = [...DEFAULT_BRANDS, ...brandNames(db)];
  const { source } = term;
  const sourcePlural = affixes(term.sourcePlural ?? '').core;
  const plural = sourcePlural && term.translationPlural ? termTranslation(sourcePlural, term.translationPlural, typed, names) : '';
  const stored = {
    source: termSource(source),
    sourcePlural: plural ? termSource(sourcePlural) : null,
    translation: termTranslation(source, term.translation, typed, names),
    translationPlural: plural || null,
  };
  return { hash: sourceHash(stored.source, stored.sourcePlural ?? undefined), ...stored };
}

/**
 * For bulk inserts: a term Sözlük already has is left alone, but takes the plural
 * it lacks, because source and translation are one row with or without it.
 */
export const KEEP_TERM_SQL = `ON CONFLICT (source_text, fold(translation)) WHERE pos IS NOT NULL DO UPDATE SET
         source_hash = excluded.source_hash, source_plural = excluded.source_plural,
         translation_plural = excluded.translation_plural, updated_at = datetime('now')
       WHERE source_plural IS NULL AND excluded.source_plural IS NOT NULL`;

/**
 * The one table of parts of speech. Three screens used to carry their own copy
 * and the copies disagreed on which words existed.
 */
export interface PosOption {
  value: string;
  /** Full label, for dropdowns. */
  option: string;
  /** Short label, for pills and messages. */
  short: string;
}

export const POS_OPTIONS: readonly PosOption[] = [
  { value: 'noun', option: 'İsim (Noun)', short: 'İsim (noun)' },
  { value: 'verb', option: 'Fiil (Verb)', short: 'Fiil (verb)' },
  { value: 'adjective', option: 'Sıfat (Adjective)', short: 'Sıfat (adj)' },
  { value: 'adverb', option: 'Zarf (Adverb)', short: 'Zarf (adv)' },
  { value: 'pronoun', option: 'Zamir (Pronoun)', short: 'Zamir (pron)' },
  { value: 'preposition', option: 'Edat (Preposition)', short: 'Edat (prep)' },
  { value: 'expression', option: 'Deyim / İfade (Expression)', short: 'Deyim (expr)' },
  { value: 'abbreviation', option: 'Kısaltma (Abbreviation)', short: 'Kısaltma (abbr)' },
];

const SHORT = new Map<string, string>([
  ['auto', 'Otomatik'],
  ...POS_OPTIONS.map((pos): [string, string] => [pos.value, pos.short]),
]);

/** A readable name for a stored part of speech; an unknown one is shown as stored. */
export function formatPos(pos: string | null | undefined): string {
  if (!pos) return 'Genel';
  return SHORT.get(pos) ?? pos;
}

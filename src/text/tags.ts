/** Anything GlotPress reads as a tag; it compares these byte for byte. */
const TAG = /<\/?[a-zA-Z][^<>]*>/g;

const codePoint = (whole: string, value: number): string =>
  value > 0 && value <= 0x10ffff ? String.fromCodePoint(value) : whole;

/** One tag whatever its spelling: `<br/>` and `<br />`, `&` and `&amp;` or `&#38;` inside an attribute. */
const sameTag = (tag: string): string =>
  tag
    .replace(/&#x([0-9a-f]{1,6});/gi, (whole, hex: string) => codePoint(whole, parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (whole, digits: string) => codePoint(whole, Number(digits)))
    .replace(/&amp;/g, '&')
    .replace(/\s*(\/?)>$/, '$1>');

/**
 * Give the translation's tags back the source's own spelling.
 *
 * A model rewrites `&amp;` in an address as `&`, or `<br/>` as `<br />`. That is
 * the same tag, but translate.wordpress.org compares the text and refuses it, so
 * the spelling is put back rather than the difference tolerated. Tags that
 * differ in more than spelling, or in number, are left for the quality checks.
 */
export function restoreTagSpelling(source: string, translation: string): string {
  const spellings = new Map<string, string[]>();
  for (const [tag] of source.matchAll(TAG)) {
    const key = sameTag(tag);
    spellings.set(key, [...(spellings.get(key) ?? []), tag]);
  }
  if (spellings.size === 0) return translation;

  const written = new Map<string, string[]>();
  for (const [tag] of translation.matchAll(TAG)) {
    const key = sameTag(tag);
    written.set(key, [...(written.get(key) ?? []), tag]);
  }
  const taken = new Map<string, number>();
  return translation.replace(TAG, (tag) => {
    const key = sameTag(tag);
    const wanted = spellings.get(key);
    const have = written.get(key)!;
    if (!wanted || wanted.length !== have.length) return tag;
    if ([...wanted].sort().join('\n') === [...have].sort().join('\n')) return tag;
    const at = taken.get(key) ?? 0;
    taken.set(key, at + 1);
    return wanted[at]!;
  });
}

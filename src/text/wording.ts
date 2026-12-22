import { foldTr } from '../db/fold.ts';
import { DEFAULT_BRANDS } from '../quality/brands.ts';

const CASE_SENSITIVE_TOKEN = /https?:\/\/[^\s<>"']+|%(?:\d+\$)?[sdfui@]|<[^>]*>|&(?:#\d+|#x[0-9a-fA-F]+|[A-Za-z][A-Za-z0-9]*);/giu;
const BRAND_TOKEN = new RegExp(`(?<![\\p{L}\\p{N}])(?:${DEFAULT_BRANDS.map((brand) => brand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?![\\p{L}\\p{N}])`, 'giu');

function protectedTokens(value: string): string[] {
  return [...value.matchAll(new RegExp(`${CASE_SENSITIVE_TOKEN.source}|${BRAND_TOKEN.source}`, 'giu'))].map((match) => match[0]);
}

/**
 * Compare a submitted and a candidate translation for approval.
 *
 * This is deliberately separate from casing restoration: restoration decides
 * what a new translation should look like, while this function decides whether
 * an existing submission already says the same thing.
 */
export function sameWording(left: string | null | undefined, right: string | null | undefined): boolean {
  const a = left ?? '';
  const b = right ?? '';
  if (a === b) return true;
  const aTokens = protectedTokens(a);
  const bTokens = protectedTokens(b);
  if (aTokens.length !== bTokens.length || aTokens.some((token, index) => token !== bTokens[index])) return false;
  const strip = (value: string): string => value.replace(new RegExp(`${CASE_SENSITIVE_TOKEN.source}|${BRAND_TOKEN.source}`, 'giu'), '\u0000');
  return foldTr(strip(a)) === foldTr(strip(b));
}

export function sameTranslation(
  left: { translation?: string | null | undefined; translationPlural?: string | null | undefined },
  right: { translation?: string | null | undefined; translationPlural?: string | null | undefined },
): boolean {
  return sameWording(left.translation, right.translation) && sameWording(left.translationPlural, right.translationPlural);
}

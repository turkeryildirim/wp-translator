import { setAppSetting } from '../db/appSettings.ts';
import type { Db } from '../db/open.ts';
import { BRAND_NAMES_KEY, brandNames, respellTerms } from '../glossary/termCase.ts';
import { DEFAULT_BRANDS } from '../quality/brands.ts';
import { badRequest } from './errors.ts';

const MAX_NAME = 80;

export const getBrandNames = (db: Db): { names: string[]; builtIn: readonly string[] } => ({
  names: brandNames(db),
  builtIn: DEFAULT_BRANDS,
});

/** Store the owner's list and put the newly listed names right in Sözlük. */
export function saveBrandNames(db: Db, input: unknown): { names: string[]; respelled: number } {
  if (!Array.isArray(input) || input.some((name) => typeof name !== 'string')) {
    throw badRequest('names bir metin listesi olmalı.');
  }
  const builtIn = new Map(DEFAULT_BRANDS.map((name) => [name.toLowerCase(), name]));
  const byKey = new Map<string, string>();
  for (const raw of input as string[]) {
    const name = raw.trim().replace(/\s+/gu, ' ');
    if (!name) continue;
    if (name.length > MAX_NAME || !/\p{L}/u.test(name)) throw badRequest(`Geçersiz marka adı: "${name.slice(0, MAX_NAME)}"`);
    const key = name.toLowerCase();
    const other = builtIn.get(key) ?? byKey.get(key);
    if (other !== undefined && other !== name) throw badRequest(`Aynı marka iki farklı yazımla verilmiş: "${other}" ve "${name}".`);
    if (!builtIn.has(key)) byKey.set(key, name);
  }
  const names = [...byKey.values()].sort((a, b) => a.localeCompare(b, 'tr'));

  return db.transaction(() => {
    const before = new Set(brandNames(db));
    setAppSetting(db, BRAND_NAMES_KEY, names.join('\n'));
    return { names, respelled: respellTerms(db, names.filter((name) => !before.has(name))) };
  })();
}

import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { rememberTranslations, splitByMemory, variantKeyOf } from '../src/ai/translationMemory.ts';
import type { TranslationMemoryScope } from '../src/ai/translationMemory.ts';

let db: Db;
const scope: TranslationMemoryScope = {
  context: { styleGuide: 'g', terms: [] },
  provider: 'agy',
  model: 'm',
};

const store = (s: string, t: string, extra: Record<string, unknown> = {}, sc = scope) =>
  rememberTranslations(db, [{ i: 0, s, ...extra }], [{ i: 0, t }], sc);
const ask = (s: string, extra: Record<string, unknown> = {}, sc = scope) =>
  splitByMemory(db, [{ i: 0, s, ...extra }], sc);
const uses = () => (db.prepare('SELECT sum(uses) AS u FROM ai_memory').get() as { u: number }).u;

beforeEach(() => {
  db = openDb(':memory:');
});

describe('translation memory variant fallback', () => {
  it('exact hit is not flagged as a variant, and stores engine and variant hash', () => {
    store('search', 'ara');
    const r = ask('search');
    expect(r.known.get(0)?.t).toBe('ara');
    expect(r.variant.size).toBe(0);
    const row = db.prepare('SELECT engine, variant_hash AS v FROM ai_memory').get() as any;
    expect(row.engine).toBe('agy');
    expect(row.v).toBe(variantKeyOf({ i: 0, s: 'search' }));
  });

  const shapes: Array<[string, string]> = [
    ['Search', 'Ara'],
    ['search...', 'ara...'],
    ['search:', 'ara:'],
    ['(search)', '(ara)'],
    [' [ search ] ', ' [ ara ] '],
    ["'search'", "'ara'"],
    ['search.', 'ara.'],
    ['SEARCH', 'Ara'],
    ['“search”', '“ara”'],
    ['search…', 'ara…'],
  ];
  it.each(shapes)('reuses the answer for %j with its own edges', (asked, expected) => {
    store('search', 'ara');
    const r = ask(asked);
    expect(r.ask).toHaveLength(0);
    expect(r.known.get(0)?.t).toBe(expected);
    expect(r.variant.has(0)).toBe(true);
  });

  it('raises to the asking source\'s case, never lowers', () => {
    store('Search', 'Ara');
    expect(ask('search').known.get(0)?.t).toBe('Ara');
    expect(ask('SEARCH').known.get(0)?.t).toBe('Ara');
  });

  it('rows that differ only in case-following agree', () => {
    store('search', 'ara');
    store('Search', 'Ara');
    expect(ask('SEARCH:').known.get(0)?.t).toBe('Ara:');
  });

  it('a variant hit counts as a use', () => {
    store('search', 'ara');
    expect(uses()).toBe(0);
    ask('Search');
    expect(uses()).toBe(1);
  });

  it('misses when the stored rows disagree on the answer', () => {
    store('search', 'ara');
    store('Search', 'arama');
    const r = ask('search:');
    expect(r.known.size).toBe(0);
    expect(r.ask).toHaveLength(1);
    expect(uses()).toBe(0);
  });

  it('rows that differ only in their own edges agree', () => {
    store('search', 'ara');
    store('search...', 'ara...');
    const r = ask('(search)');
    expect(r.known.get(0)?.t).toBe('(ara)');
  });

  it('plural never uses the variant', () => {
    store('item', 'öğe');
    const r = ask('Item', { p: 'items' });
    expect(r.known.size).toBe(0);
    expect(variantKeyOf({ i: 0, s: 'item', p: 'items' })).toBeNull();
  });

  it('does not cross context, rules or different words', () => {
    store('search', 'ara', { c: 'verb' });
    expect(ask('Search').known.size).toBe(0);
    expect(ask('Search', { c: 'verb' }).known.get(0)?.t).toBe('Ara');
    expect(ask('Search', { c: 'verb' }, { ...scope, model: 'other' }).known.size).toBe(0);
    expect(ask('Search all', { c: 'verb' }).known.size).toBe(0);
  });

  it('rows stored without a variant hash have no fallback', () => {
    store('search', 'ara');
    db.prepare('UPDATE ai_memory SET variant_hash = NULL').run();
    expect(ask('Search').known.size).toBe(0);
    expect(ask('search').known.get(0)?.t).toBe('ara');
  });
});

describe('variant lookup plan', () => {
  it('uses idx_ai_memory_variant', () => {
    const plan = (db
      .prepare(
        `EXPLAIN QUERY PLAN SELECT id FROM ai_memory WHERE kind = ? AND variant_hash = ? AND rules_hash = ?`,
      )
      .all('translation', 'x', 'y') as Array<{ detail: string }>).map((r) => r.detail).join(' ');
    expect(plan).toMatch(/idx_ai_memory_variant/);
  });
});

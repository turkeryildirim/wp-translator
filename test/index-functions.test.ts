import { describe, expect, it } from 'vitest';
import { fold } from '../src/db/fold.ts';
import { sourceHash, sourceSkeletonHash, sourceVariantHash, variantText } from '../src/glossary/key.ts';
import { openDb } from '../src/db/open.ts';

/**
 * `idx_glossary_variant` (migration 19) and `idx_glossary_fold` (migration 21)
 * store the OUTPUT of these functions. If an output changes without a REINDEX
 * migration, existing rows silently stop matching. These tables pin the outputs
 * so such a change fails here and forces the migration to be written.
 */
describe('variantText output is pinned (idx_glossary_variant)', () => {
  it.each([
    ['Save', 'save'],
    ['Save.', 'save'],
    ['  Save changes!  ', 'save changes'],
    ['“Hello”', 'hello'],
    ['(Optional)', 'optional'],
    ['Read more…', 'read more'],
    ['- Dash -', 'dash'],
    ['Don’t', 'don’t'],
    ['100%', '100%'],
    ['#hash_tag/&', 'hash_tag/&'],
    ['Undo?', 'undo?'],
    ['See more →', 'see more'],
    ['← Back', 'back'],
    ['Visit ↗\uFE0F', 'visit'],
    ['Visit ↗\uFE0E', 'visit'],
    ['• Item', 'item'],
    ['Loading&hellip;', 'loading'],
    ['Loading&#8230;', 'loading'],
    ['&mdash; Select &#8212;', 'select'],
    ['Next &rarr;', 'next'],
    ['&larr; Prev', 'prev'],
    ['&raquo;More&#187;', 'more'],
    ['#website', 'website'],
    ['+ Add %s', 'add %s'],
    ['* required', 'required'],
    ['"#website"', 'website'],
    ['#%s', '#%s'],
    ['#1', '#1'],
    ['### x', 'x'],
    ['###token###', '###token###'],
    ['== x ==', 'x'],
    ['- settings : ', 'settings'],
    ['settings;', 'settings'],
    ['&copy; Foo &#169;', 'foo'],
    ['© Foo®', 'foo'],
    ['&#151; x &quot;', 'x'],
    ['x &amp;', 'x &amp;'],
    ['&starf; x &sung;', 'x'],
    ['☞ x ⟶', 'x'],
    ['x &frac12;', 'x &frac12;'],
    ['x &le;', 'x &le;'],
    ['x &euro;', 'x &euro;'],
    ['&Ccedil;ok', '&ccedil;ok'],
    ['x ~', 'x'],
    ['x \\', 'x'],
    ['x =', 'x'],
    ['/ month', 'month'],
    ['https://x.org/', 'https://x.org/'],
    ['&#9656; x &#x2192;', 'x'],
    ['⚠️ x 🎉', 'x'],
    ['Next >>', 'next'],
    ['<br />', '<br />'],
    ['Name™', 'name'],
    ['**bold**', '**bold**'],
    ['C#', 'c#'],
    ['Name *', 'name'],
    ['Name +', 'name +'],
    ['/path/', '/path/'],
    ['%@', '%@'],
    ['$@', '$@'],
    ['&ndash; x', 'x'],
    ['İstanbul', 'i̇stanbul'],
    ['ISTANBUL', 'istanbul'],
    ['', ''],
    ['...', ''],
  ])('%j -> %j', (input, expected) => {
    expect(variantText(input)).toBe(expected);
  });

  it('keeps the hash derived from it stable', () => {
    expect(sourceVariantHash('Save.', null)).toBe(sourceVariantHash('save', null));
    expect(sourceVariantHash('Save', null)).toMatch(/^[0-9a-f]{64}$/);
    expect(sourceVariantHash('...', null)).toBeNull();
  });
});

describe('source_skeleton_hash output is pinned (idx_glossary_skeleton)', () => {
  it('hashes the placeholder sequence, not the separators', () => {
    expect(sourceSkeletonHash('%s / %d')).toBe(sourceHash('skeleton:%s %d', ''));
    expect(sourceSkeletonHash('%s / %d')).toBe(sourceSkeletonHash('%s@%d'));
    expect(sourceSkeletonHash('%1$s &#8211; %2$s')).toBe(sourceHash('skeleton:%1$s %2$s', ''));
    expect(sourceSkeletonHash('%s / %d')).not.toBe(sourceSkeletonHash('%d / %d'));
    expect(sourceSkeletonHash('%s / %d')).toMatch(/^[0-9a-f]{64}$/);
  });

  it('is null for plural units and unsafe texts', () => {
    expect(sourceSkeletonHash('%s / %d', '%s / %d')).toBeNull();
    expect(sourceSkeletonHash('Search %s')).toBeNull();
    expect(sourceSkeletonHash('100%')).toBeNull();
  });

  it('the registered SQL function agrees with the TypeScript one', () => {
    const db = openDb(':memory:');
    const sql = (a: string, b: string | null) =>
      (db.prepare('SELECT source_skeleton_hash(?, ?) AS h').get(a, b) as { h: string | null }).h;
    expect(sql('%s / %d', null)).toBe(sourceSkeletonHash('%s / %d'));
    expect(sql('%s / %d', '%s')).toBeNull();
    expect(sql('Save', null)).toBeNull();
  });
});

describe('fold output is pinned (idx_glossary_fold)', () => {
  it.each([
    ['Save', 'save'],
    ['SAVE', 'save'],
    ['İstanbul', 'istanbul'],
    ['Iğdır', 'iğdir'],
    ['ISPARTA', 'isparta'],
    ['ışık', 'işik'],
    ['Ünite', 'ünite'],
    ['', ''],
  ])('%j -> %j', (input, expected) => {
    expect(fold(input)).toBe(expected);
  });

  it('the registered SQL function agrees with the TypeScript one', () => {
    const db = openDb(':memory:');
    for (const text of ['İstanbul', 'Iğdır', 'ışık', 'Save']) {
      const row = db.prepare('SELECT fold(?) AS f').get(text) as { f: string };
      expect(row.f).toBe(fold(text));
    }
  });

  it('registers the functions as deterministic, which expression indexes require', () => {
    const db = openDb(':memory:');
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_glossary_fold','idx_glossary_variant','idx_glossary_skeleton')`)
      .all();
    expect(indexes).toHaveLength(3);
  });
});

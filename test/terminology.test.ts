import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { baseForms, collectTerms, MAX_TERMS, termQueries } from '../src/glossary/terminology.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';

let db: Db;
let ecommerce: number;
let other: number;
let projectId: number;

const addTag = (name: string): number =>
  Number(db.prepare(`INSERT INTO tags (name) VALUES (?)`).run(name).lastInsertRowid);

const addTerm = (tagId: number, source: string, translation: string, pos?: string): void => {
  db.prepare(
    `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, pos, tag_id, translation, origin)
     VALUES (?, ?, NULL, ?, ?, ?, 'owner')`,
  ).run(sourceHash(source), source, pos ?? null, tagId, translation);
};

beforeEach(() => {
  db = openDb(':memory:');
  ecommerce = addTag('ecommerce');
  other = addTag('other');
  projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: 't' },
    { headers: {}, units: [] },
  );
  setProjectTags(db, projectId, [ecommerce]);
});

describe('terminology retrieval', () => {
  it('finds a single-word term inside a sentence', () => {
    addTerm(ecommerce, 'Item', 'Ürün', 'noun');

    expect(collectTerms(db, projectId, ['Remove this item from the cart'])).toEqual([
      { source: 'Item', readings: [{ translation: 'Ürün', pos: 'noun' }] },
    ]);
  });

  it('matches regardless of case in the source string', () => {
    addTerm(ecommerce, 'Overlay position', 'Yer paylaşımı konumu');

    expect(collectTerms(db, projectId, ['Change the OVERLAY POSITION now'])).toHaveLength(1);
  });

  it('finds multi-word terms', () => {
    addTerm(ecommerce, 'Add to cart', 'Sepete ekle');

    expect(collectTerms(db, projectId, ['The Add to cart button is hidden'])).toEqual([
      { source: 'Add to cart', readings: [{ translation: 'Sepete ekle' }] },
    ]);
  });

  it('reports every translation a term has, which is the case that matters', () => {
    // A term the glossary translates more than one way is exactly what the model
    // cannot guess, and most strings carrying a known term carry one of these.
    addTerm(ecommerce, 'Item', 'Ürün', 'noun');
    addTerm(other, 'Item', 'Öge', 'noun');
    setProjectTags(db, projectId, [ecommerce, other]);

    expect(collectTerms(db, projectId, ['Delete item'])).toEqual([
      {
        source: 'Item',
        readings: [
          { translation: 'Öge', pos: 'noun' },
          { translation: 'Ürün', pos: 'noun' },
        ],
      },
    ]);
  });

  it('ignores terms under tags the project does not carry', () => {
    addTerm(other, 'Item', 'Öge');

    expect(collectTerms(db, projectId, ['Delete item'])).toEqual([]);
  });

  it('ignores glossary entries too long to be terms', () => {
    const sentence = 'This is a long sentence that is a string, not a term at all';
    addTerm(ecommerce, sentence, 'Uzun cümle');

    expect(collectTerms(db, projectId, [sentence])).toEqual([]);
  });

  it('does not match a term spanning a word boundary it does not have', () => {
    addTerm(ecommerce, 'cart', 'sepet');

    expect(collectTerms(db, projectId, ['Descartes wrote this'])).toEqual([]);
  });

  it('deduplicates across the batch', () => {
    addTerm(ecommerce, 'Item', 'Ürün', 'noun');

    expect(collectTerms(db, projectId, ['One item', 'Another item', 'Third item'])).toHaveLength(1);
  });

  it('keeps noun and verb readings of the same term apart', () => {
    // The official glossary distinguishes these, and it is the item→ürün/öge
    // problem at term level: `archive` is arşiv as a noun, arşivle as a verb.
    addTerm(ecommerce, 'archive', 'arşiv', 'noun');
    addTerm(ecommerce, 'archive', 'arşivle', 'verb');

    expect(collectTerms(db, projectId, ['Move to archive'])).toEqual([
      {
        source: 'archive',
        readings: [
          { translation: 'arşiv', pos: 'noun' },
          { translation: 'arşivle', pos: 'verb' },
        ],
      },
    ]);
  });

  it('returns nothing for an empty batch', () => {
    addTerm(ecommerce, 'Item', 'Ürün');

    expect(collectTerms(db, projectId, [])).toEqual([]);
  });
});

const addRow = (
  tagId: number,
  source: string,
  translation: string,
  extra: { pos?: string; official?: boolean } = {},
): void => {
  db.prepare(
    `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, pos, tag_id, translation, origin, is_official)
     VALUES (?, ?, NULL, ?, ?, ?, 'owner', ?)`,
  ).run(sourceHash(source), source, extra.pos ?? null, tagId, translation, extra.official ? 1 : 0);
};

describe('which glossary rows count as terminology', () => {
  it('does not offer one-word translation-memory rows as approved terms', () => {
    addRow(ecommerce, 'In', 'İçinde');
    addRow(ecommerce, 'On', 'Açık');
    addRow(ecommerce, 'All', 'Tümü');

    expect(collectTerms(db, projectId, ['Turn it on', 'Show all in a list'])).toEqual([]);
  });

  it('offers translation-memory rows of two or more words', () => {
    addRow(ecommerce, 'Add to cart', 'Sepete ekle');

    expect(collectTerms(db, projectId, ['Add to cart now']).map((t) => t.source)).toEqual(['Add to cart']);
  });

  it('offers terminology rows of one word', () => {
    addRow(ecommerce, 'on', 'açık', { pos: 'adjective' });

    expect(collectTerms(db, projectId, ['Turn it on']).map((t) => t.source)).toEqual(['on']);
  });

  it('marks official terms and puts them first, readings included', () => {
    addRow(ecommerce, 'Add to cart', 'Sepete ekle');
    addRow(ecommerce, 'Zebra', 'zebra', { pos: 'noun' });
    addRow(ecommerce, 'Widget', 'Bileşen', { pos: 'noun' });
    addRow(ecommerce, 'Widget', 'Araç', { pos: 'noun', official: true });

    const terms = collectTerms(db, projectId, ['Add to cart a zebra widget']);
    expect(terms.map((t) => t.source)).toEqual(['Widget', 'Add to cart', 'Zebra']);
    expect(terms[0]).toEqual({
      source: 'Widget',
      official: true,
      readings: [
        { translation: 'Araç', pos: 'noun', official: true },
        { translation: 'Bileşen', pos: 'noun' },
      ],
    });
    expect(terms[1]!.official).toBeUndefined();
  });

  it('caps the number of terms, keeping official and longer ones', () => {
    for (let n = 0; n < MAX_TERMS + 20; n += 1) addRow(ecommerce, `term${String.fromCharCode(97 + (n % 26))}${'x'.repeat(Math.floor(n / 26))}`, 'a', { pos: 'noun' });
    addRow(ecommerce, 'Official', 'resmî', { pos: 'noun', official: true });
    const words = [...Array(MAX_TERMS + 20).keys()].map((n) => `term${String.fromCharCode(97 + (n % 26))}${'x'.repeat(Math.floor(n / 26))}`);

    const terms = collectTerms(db, projectId, [`Official ${words.join(' ')}`]);
    expect(terms).toHaveLength(MAX_TERMS);
    expect(terms[0]!.source).toBe('Official');
    // Of the shortest names, the alphabetically last are dropped.
    expect(terms.some((t) => t.source === 'termz')).toBe(false);
    expect(terms.some((t) => t.source.endsWith('xxx'))).toBe(true);
  });
});

describe('English inflection in candidate generation', () => {
  it('derives base forms conservatively', () => {
    expect(baseForms('plugins')).toContain('plugin');
    expect(baseForms('categories')).toContain('category');
    expect(baseForms('boxes')).toContain('box');
    expect(baseForms('logged')).toContain('log');
    expect(baseForms('dated')).toContain('date');
    expect(baseForms('loading')).toContain('load');
    expect(baseForms('logging')).toContain('log');
    // Stems under three characters are never offered.
    expect(baseForms('bed')).toEqual([]);
    expect(baseForms('is')).toEqual([]);
  });

  it('finds a term through its plural, past tense and gerund', () => {
    addRow(ecommerce, 'plugin', 'eklenti', { pos: 'noun' });
    addRow(ecommerce, 'log in', 'oturum aç', { pos: 'verb' });
    addRow(ecommerce, 'category', 'kategori', { pos: 'noun' });

    expect(collectTerms(db, projectId, ['Manage plugins']).map((t) => t.source)).toEqual(['plugin']);
    expect(collectTerms(db, projectId, ['You are logged in']).map((t) => t.source)).toEqual(['log in']);
    expect(collectTerms(db, projectId, ['All categories']).map((t) => t.source)).toEqual(['category']);
  });

  it('shows the glossary\'s own source form, not the inflected one', () => {
    addRow(ecommerce, 'Plugin', 'Eklenti', { pos: 'noun' });

    expect(collectTerms(db, projectId, ['Deactivate plugins'])[0]!.source).toBe('Plugin');
  });

  it('never changes glossary fills: they stay exact', async () => {
    const { applyGlossary } = await import('../src/glossary/match.ts');
    addRow(ecommerce, 'plugin', 'eklenti', { pos: 'noun' });
    const id = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/x', translateUrl: 'x' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'plugins' } as never] },
    );
    setProjectTags(db, id, [ecommerce]);

    expect(applyGlossary(db, id).filled).toBe(0);
  });
});

describe('terminology lookup plans', () => {
  it('reads glossary rows by key, never by scanning the table', () => {
    const queries = termQueries(2);
    for (const sql of [queries.terms, queries.memory]) {
      const plan = db
        .prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all(JSON.stringify(['x']), 1, 2) as { detail: string }[];
      const details = plan.map((row) => row.detail);
      expect(details.some((d) => /SCAN (?:glossary_entries|g)\b/.test(d) && !/USING/.test(d))).toBe(false);
      expect(details.some((d) => /SEARCH glossary_entries USING/.test(d))).toBe(true);
    }
  });

  it('looks term rows up through the variant index of migration 22', () => {
    const plan = db
      .prepare(`EXPLAIN QUERY PLAN ${termQueries(2).terms}`)
      .all(JSON.stringify(['x']), 1, 2) as { detail: string }[];
    expect(plan.map((row) => row.detail).join(' | ')).toContain('idx_glossary_term_variant');
  });
});

describe('case-insensitive term lookup', () => {
  it.each([
    ['Custom CSS', 'Add custom CSS here'],
    ['Custom CSS', 'Custom css rules'],
    ['oEmbed', 'Enable OEMBED'],
    ['oEmbed', 'enable oembed'],
  ])('term %j is found in %j', (term, sentence) => {
    addTerm(ecommerce, term, 'x', 'noun');
    expect(collectTerms(db, projectId, [sentence]).map((t) => t.source)).toEqual([term]);
  });

  it('finds a term appearing only in the plural source', () => {
    addTerm(ecommerce, 'Widget', 'Bileşen', 'noun');
    expect(collectTerms(db, projectId, ['%d thing', 'Delete all widgets'])).toHaveLength(1);
    expect(collectTerms(db, projectId, ['Zero'])).toEqual([]);
  });

  it('finds a term row that has a source_plural by its singular text', () => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, source_plural, msgctxt, pos, tag_id, translation, origin)
       VALUES (?, 'Item', 'Items', NULL, 'noun', ?, 'Öğe', 'owner')`,
    ).run(sourceHash('Item', 'Items'), ecommerce);
    expect(collectTerms(db, projectId, ['Delete this item']).map((t) => t.source)).toEqual(['Item']);
  });

  it('does not let inflection folding pull in unrelated short terms', () => {
    addTerm(ecommerce, 'New', 'Yeni');
    addTerm(ecommerce, 'See', 'Gör');
    expect(collectTerms(db, projectId, ['Latest news', 'Seed value'])).toEqual([]);
  });
});

describe('baseForms', () => {
  it.each([
    ['plugins', 'plugin'],
    ['categories', 'category'],
    ['logged', 'log'],
    ['pages', 'page'],
    ['settings', 'setting'],
    ['used', 'use'],
    ['updating', 'update'],
    ['saved', 'save'],
  ])('%s includes %s', (word, base) => {
    expect(baseForms(word)).toContain(base);
  });

  it.each([
    'being', 'thing', 'this', 'does', 'series', 'string', 'speed', 'news', 'seed', 'need', 'feed', 'species',
    'goes', 'status', 'address', 'access', 'class', 'process', 'always', 'perhaps', 'during', 'nothing',
    'something', 'anything', 'everything',
  ])('leaves %s alone', (word) => {
    expect(baseForms(word)).toEqual([]);
  });

  it('never offers a form equal to the word, or a stem shorter than the rules allow', () => {
    for (const word of ['Latest', 'Seeded', 'Bed', 'Dated', 'Added', 'Using', 'Cart', 'Items']) {
      for (const form of baseForms(word)) expect(form).not.toBe(word.toLowerCase());
    }
    expect(baseForms('Latest')).toEqual([]);
    expect(baseForms('Seeded')).not.toContain('see');
  });
});

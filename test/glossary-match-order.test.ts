import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { applyGlossary, type GlossaryFrom } from '../src/glossary/match.ts';
import { collectTerms } from '../src/glossary/terminology.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/** Owner spec: Sözlük (pos IS NOT NULL) fills first, then Terim Bankası (pos IS NULL, not ignored). */

let db: Db;
let tag: number;

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
});

interface EntryOptions {
  pos?: string | null;
  plural?: string;
  translationPlural?: string;
  official?: boolean;
  ignored?: boolean;
  tagId?: number;
}

const addEntry = (source: string, translation: string, options: EntryOptions = {}): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, source_plural, tag_id, translation, translation_plural,
            origin, pos, is_official, ignored)
         VALUES (?, ?, ?, ?, ?, ?, 'owner', ?, ?, ?)`,
      )
      .run(
        sourceHash(source, options.plural),
        source,
        options.plural ?? null,
        options.tagId ?? tag,
        translation,
        options.translationPlural ?? null,
        options.pos === undefined ? null : options.pos,
        options.official ? 1 : 0,
        options.ignored ? 1 : 0,
      ).lastInsertRowid,
  );

const sozluk = (source: string, translation: string, options: EntryOptions = {}): number =>
  addEntry(source, translation, { pos: 'noun', ...options });
const termbank = (source: string, translation: string, options: EntryOptions = {}): number =>
  addEntry(source, translation, { ...options, pos: null });

const project = (units: Partial<TranslationUnit>[], tagIds: number[] = [tag]): number => {
  const id = importProject(
    db,
    { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: `t${Math.random()}` },
    catalogue(units),
  );
  setProjectTags(db, id, tagIds);
  return id;
};

const unit = (projectId: number, msgid: string) =>
  db
    .prepare(
      `SELECT state, provenance, msgstr, msgstr_plural AS plural, glossary_entry_id AS entryId
         FROM translation_units WHERE project_id = ? AND msgid = ?`,
    )
    .get(projectId, msgid) as {
    state: string;
    provenance: string | null;
    msgstr: string | null;
    plural: string | null;
    entryId: number | null;
  };

beforeEach(() => {
  db = openDb(':memory:');
  tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('wp')`).run().lastInsertRowid);
});

describe('Sözlük before Terim Bankası', () => {
  it('fills from Sözlük when both stores know the string, as an exact (ok) fill', () => {
    const fromSozluk = sozluk('Search', 'Ara');
    termbank('Search', 'Arama');
    const id = project([{ msgid: 'Search' }]);

    expect(applyGlossary(db, id)).toEqual({ filled: 1, alternatives: 0, unmatched: 0 });
    expect(unit(id, 'Search')).toMatchObject({ msgstr: 'Ara', state: 'ok', entryId: fromSozluk });
  });

  it('honours the target state option for an exact Sözlük fill', () => {
    sozluk('Search', 'Ara');
    const id = project([{ msgid: 'Search' }]);

    applyGlossary(db, id, { state: 'review' });
    expect(unit(id, 'Search').state).toBe('review');
  });

  it('matches Sözlük whatever the project tags (Sözlük has no tags), while Terim Bankası needs one', () => {
    sozluk('Search', 'Ara');
    termbank('Filter', 'Süz');
    const id = project([{ msgid: 'Search' }, { msgid: 'Filter' }], []);

    expect(applyGlossary(db, id)).toEqual({ filled: 1, alternatives: 0, unmatched: 1 });
    expect(unit(id, 'Search').msgstr).toBe('Ara');
    expect(unit(id, 'Filter').state).toBe('untranslated');
  });

  it('fills the first of several different Sözlük translations into review, owner rows before official ones', () => {
    sozluk('Post', 'Gönderi', { official: true }); // lowest id, but official
    const owner = sozluk('Post', 'Yazı');
    sozluk('Post', 'Yayınla', { pos: 'verb' });
    const id = project([{ msgid: 'Post' }]);

    expect(applyGlossary(db, id)).toEqual({ filled: 1, alternatives: 1, unmatched: 0 });
    expect(unit(id, 'Post')).toMatchObject({ msgstr: 'Yazı', state: 'review', entryId: owner });
  });

  it('takes the lowest id among equally ranked Sözlük rows', () => {
    const first = sozluk('Post', 'Gönderi');
    sozluk('Post', 'Yayınla', { pos: 'verb' });
    const id = project([{ msgid: 'Post' }]);

    applyGlossary(db, id);
    expect(unit(id, 'Post')).toMatchObject({ msgstr: 'Gönderi', state: 'review', entryId: first });
  });

  it('compares sources in lowercase and writes the translation in sentence case', () => {
    const entry = sozluk('external services', 'harici servisler');
    const spellings = ['EXTERNAL SERVICES', 'External Services', 'external services', 'External services'];
    const id = project(spellings.map((msgid) => ({ msgid })));

    applyGlossary(db, id);
    for (const msgid of spellings) {
      expect(unit(id, msgid)).toMatchObject({ msgstr: 'Harici servisler', state: 'ok', entryId: entry });
    }
  });

  it('fills a Sözlük variant only when all variant rows agree', () => {
    sozluk('search', 'Ara');
    sozluk('search', 'Arama');
    const id = project([{ msgid: 'SEARCH' }, { msgid: 'search.' }]);

    applyGlossary(db, id);
    // The term itself takes the first wording; on a guess about the edges Sözlük declines.
    expect(unit(id, 'SEARCH')).toMatchObject({ msgstr: 'Ara', state: 'review' });
    expect(unit(id, 'search.').state).toBe('untranslated');
  });

  it('falls through to Terim Bankası when Sözlük has nothing', () => {
    const entry = termbank('Filter', 'Süz');
    const id = project([{ msgid: 'Filter' }]);

    applyGlossary(db, id);
    expect(unit(id, 'Filter')).toMatchObject({ msgstr: 'Süz', state: 'ok', entryId: entry });
  });

  describe('plurals', () => {
    it('fills a plural unit from a Sözlük row that has both plural halves', () => {
      sozluk('%d item', '%d öğe', { plural: '%d items', translationPlural: '%d öğe' });
      const id = project([{ msgid: '%d item', msgidPlural: '%d items' }]);

      applyGlossary(db, id);
      expect(unit(id, '%d item')).toMatchObject({ msgstr: '%d öğe', plural: '%d öğe', state: 'ok' });
    });

    it('skips a Sözlük row without plural halves for a plural unit and tries Terim Bankası', () => {
      sozluk('item', 'öğe');
      termbank('item', 'ürün', { plural: 'items', translationPlural: 'ürünler' });
      const id = project([{ msgid: 'item', msgidPlural: 'items' }]);

      applyGlossary(db, id);
      expect(unit(id, 'item')).toMatchObject({ msgstr: 'ürün', plural: 'ürünler' });
    });

    it('fills a singular unit from a row that also has a plural, without the plural', () => {
      sozluk('item', 'öğe', { plural: 'items', translationPlural: 'öğeler' });
      const id = project([{ msgid: 'item' }]);

      applyGlossary(db, id);
      expect(unit(id, 'item')).toMatchObject({ msgstr: 'Öğe', plural: null, state: 'ok' });
    });
  });
});

describe('the from option', () => {
  beforeEach(() => {
    sozluk('Search', 'Ara');
    termbank('Filter', 'Süz');
  });
  const run = (from?: GlossaryFrom) => {
    const id = project([{ msgid: 'Search' }, { msgid: 'Filter' }]);
    const result = applyGlossary(db, id, from ? { from } : {});
    return { id, result };
  };

  it('uses both stores by default and for all', () => {
    expect(run().result.filled).toBe(2);
    expect(run('all').result.filled).toBe(2);
  });

  it("'sozluk' leaves Terim Bankası alone", () => {
    const { id, result } = run('sozluk');
    expect(result).toMatchObject({ filled: 1, unmatched: 1 });
    expect(unit(id, 'Filter').state).toBe('untranslated');
  });

  it("'termbank' leaves Sözlük alone", () => {
    const { id, result } = run('termbank');
    expect(result).toMatchObject({ filled: 1, unmatched: 1 });
    expect(unit(id, 'Search').state).toBe('untranslated');
    expect(unit(id, 'Filter').msgstr).toBe('Süz');
  });
});

/** [unit source, text it is filled with], all variants of the entry "search" → "Ara". */
const SHAPES: [string, string][] = [
  ['search.', 'Ara.'],
  ['Search', 'Ara'],
  ['search:', 'Ara:'],
  ['search -', 'Ara -'],
  ['-search', '-Ara'],
  ['(search)', '(Ara)'],
  [' [ search ] ', ' [ Ara ] '],
  ["'search'", "'Ara'"],
  ['search...', 'Ara...'],
  ['search : ', 'Ara : '],
  ['SEARCH', 'Ara'],
  ['search…', 'Ara…'],
  ['search!', 'Ara!'],
  ['“search”', '“Ara”'],
  ['"search"', '"Ara"'],
];

describe.each([
  ['Sözlük', 'sozluk' as const, (): number => sozluk('search', 'Ara')],
  ['Terim Bankası', 'termbank' as const, (): number => termbank('search', 'Ara')],
])('edge-punctuation and case variants in %s', (_name, from, add) => {
  it.each(SHAPES)('fills %j with %j; a guess waits in review', (source, expected) => {
    const entry = add();
    const id = project([{ msgid: source }]);

    expect(applyGlossary(db, id, { from })).toMatchObject({ filled: 1, unmatched: 0 });
    expect(unit(id, source)).toMatchObject({
      msgstr: expected,
      // Another casing of a Sözlük term is the term itself, not a guess.
      state: from === 'sozluk' && source.toLowerCase() === 'search' ? 'ok' : 'review',
      entryId: entry,
    });
  });

  it('treats pure-whitespace differences as exact (ok)', () => {
    add();
    const id = project([{ msgid: ' search ' }]);

    applyGlossary(db, id, { from });
    expect(unit(id, ' search ')).toMatchObject({ msgstr: ' Ara ', state: 'ok' });
  });
});

describe('ignored Terim Bankası rows', () => {
  it('are never used to fill, exactly or as a variant, and come back when switched on again', () => {
    const exact = termbank('Filter', 'Süz', { ignored: true });
    termbank('search', 'Ara', { ignored: true });
    const id = project([{ msgid: 'Filter' }, { msgid: 'Search.' }]);

    expect(applyGlossary(db, id)).toEqual({ filled: 0, alternatives: 0, unmatched: 2 });

    db.prepare(`UPDATE glossary_entries SET ignored = 0`).run();
    expect(applyGlossary(db, id).filled).toBe(2);
    expect(unit(id, 'Filter').entryId).toBe(exact);
  });

  it('are skipped in favour of an active reading, also with the any-tag fallback', () => {
    termbank('Filter', 'Süz', { ignored: true });
    const active = termbank('Filter', 'Filtre', { tagId: tag });
    const id = project([{ msgid: 'Filter' }], []);

    applyGlossary(db, id, { fallbackAnyTag: true });
    expect(unit(id, 'Filter')).toMatchObject({ msgstr: 'Filtre', entryId: active });
  });

  it('are never shown to the model as prompt terminology', () => {
    termbank('Add to cart', 'Sepete ekle');
    const hidden = termbank('Order summary', 'Sipariş özeti', { ignored: true });
    const id = project([{ msgid: 'x' }]);

    const terms = collectTerms(db, id, ['Add to cart now', 'Order summary here']);
    expect(terms.map((term) => term.source)).toEqual(['Add to cart']);

    db.prepare(`UPDATE glossary_entries SET ignored = 0 WHERE id = ?`).run(hidden);
    expect(collectTerms(db, id, ['Order summary here']).map((term) => term.source)).toEqual(['Order summary']);
  });
});

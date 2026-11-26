import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { carryCase, carryVariant, sourceHash } from '../src/glossary/key.ts';
import { findGlossarySuggestions, findTmSuggestions } from '../src/server/review.ts';

describe('carryVariant: the translation follows the unit source\'s case', () => {
  it.each([
    ['Search', 'search', 'ara', 'Ara'],
    ['Search Button', 'search button', 'arama düğmesi', 'Arama düğmesi'],
    ['help center', 'Help Center', 'Yardım merkezi', 'yardım merkezi'],
    ['Integrations', 'integrations', 'bütünleştirme', 'Bütünleştirme'],
    ['integrations', 'Integrations', 'Bütünleştirme', 'bütünleştirme'],
    ['SEARCH', 'search', 'ara', 'ARA'],
    ['SEARCH', 'Search', 'Ara', 'ARA'],
    ['INSTALL NOW', 'install now', 'şimdi yükle', 'ŞİMDİ YÜKLE'],
    ['Install', 'install', 'yükle', 'Yükle'],
    ['install', 'Install', 'Yükle', 'yükle'],
    ['Import', 'import', 'içe aktar', 'İçe aktar'],
    ['ignore', 'Ignore', 'Yok say', 'yok say'],
    ['Image', 'image', 'ışık', 'Işık'],
    ['image', 'Image', 'Işık', 'ışık'],
    ['Imagine', 'imagine', 'ıslak', 'Islak'],
    ['imagine', 'Imagine', 'İsim', 'isim'],
  ])('unit %j, entry %j: %j becomes %j', (unit, entry, translation, expected) => {
    expect(carryVariant(unit, entry, translation)).toBe(expected);
  });

  it.each([
    ['wordpress plugin', 'WordPress Plugin', 'WordPress eklentisi'],
    ['url', 'URL', 'URL'],
    ['ios app', 'iOS App', 'iOS uygulaması'],
    ['google analytics', 'Google Analytics', 'Google Analytics'],
    ['wordpress news', 'WordPress News', 'WordPress haberleri'],
    ['jetpack stats', 'Jetpack Stats', 'Jetpack istatistikleri'],
  ])('keeps a name or acronym: unit %j, entry %j stays %j', (unit, entry, translation) => {
    expect(carryVariant(unit, entry, translation)).toBe(translation);
  });

  it('does not touch what does not start with a letter', () => {
    expect(carryVariant('%s items', '%s Items', '%s öğe')).toBe('%s öğe');
    expect(carryVariant('%s Items', '%s items', '%s öğe')).toBe('%s öğe');
    expect(carryVariant('Items', 'items', '<b>öğe</b>')).toBe('<b>öğe</b>');
    expect(carryVariant('Items', 'items', '3 öğe')).toBe('3 öğe');
    expect(carryVariant('2 items', '2 Items', 'Öğe 2')).toBe('Öğe 2');
  });

  it('keeps placeholders, tags and entities when upper-casing', () => {
    expect(carryVariant('SAVE %s', 'Save %s', '%s kaydet')).toBe('%s KAYDET');
    expect(carryVariant('SAVE %1$s', 'Save %1$s', '%1$s ve <b>kaydet</b> &amp; çık')).toBe(
      '%1$s VE <b>KAYDET</b> &amp; ÇIK',
    );
  });

  it('ALL CAPS needs two letters; a single capital is only a first letter', () => {
    expect(carryVariant('A', 'a', 'b')).toBe('B');
    expect(carryVariant('SEARCH', 'SEARCH', 'ara')).toBe('ara');
  });

  it('carries edges and case together', () => {
    expect(carryVariant('Search...', 'search', 'ara')).toBe('Ara...');
    expect(carryVariant('search:', 'Search', 'Ara')).toBe('ara:');
    expect(carryVariant('SEARCH!', 'search', 'ara')).toBe('ARA!');
  });

  it('leaves the translation alone when the unit and entry sources are equal', () => {
    expect(carryCase('Search', 'Search', 'aRA')).toBe('aRA');
    expect(carryCase('Search.', 'Search', 'aRA')).toBe('aRA');
    expect(carryVariant('Search', 'Search', 'ara')).toBe('ara');
  });

  it('only raises or lowers the first letter; interior words keep the entry\'s casing', () => {
    expect(carryCase('Search Box', 'search box', 'arama Kutusu')).toBe('Arama Kutusu');
    expect(carryCase('search box', 'Search Box', 'Arama Kutusu')).toBe('arama Kutusu');
  });

  it('does not lower when the entry source was not capitalised', () => {
    expect(carryCase('search', 'sEARCH', 'Ara')).toBe('Ara');
  });
});

describe('inspector candidates show the re-cased, re-edged wording', () => {
  const setup = () => {
    const db = openDb(':memory:');
    const tag = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    const project = Number(
      db
        .prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin','wp-plugins/x','u')`)
        .run().lastInsertRowid,
    );
    const add = (source: string, translation: string, pos: string | null, plural?: [string, string]): void => {
      db.prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, source_plural, tag_id, translation, translation_plural, origin, pos)
         VALUES (?, ?, ?, ?, ?, ?, 'owner', ?)`,
      ).run(sourceHash(source, plural?.[0]), source, plural?.[0] ?? null, tag, translation, plural?.[1] ?? null, pos);
    };
    return { db, project, add };
  };

  it('Sözlük: singular and plural, and an exact row is left as stored', () => {
    const { db, project, add } = setup();
    add('search', 'ara', 'verb');
    add('comment', 'yorum', 'noun', ['comments', 'yorumlar']);
    expect(findGlossarySuggestions(db, project, 'Search...').map((r) => r.translation)).toEqual(['Ara...']);
    expect(findGlossarySuggestions(db, project, 'search').map((r) => r.translation)).toEqual(['ara']);
    const [row] = findGlossarySuggestions(db, project, 'Comment', 'Comments');
    expect(row).toMatchObject({ translation: 'Yorum', translationPlural: 'Yorumlar' });
    expect(row).not.toHaveProperty('sourcePlural');
  });

  it('Terim Bankası: a case variant is re-cased, a different wording is not', () => {
    const { db, project, add } = setup();
    add('Search Button', 'Arama düğmesi', null);
    const found = findTmSuggestions(db, project, 'search button');
    expect(found[0]).toMatchObject({ source: 'Search Button', translation: 'arama düğmesi' });
    const near = findTmSuggestions(db, project, 'Search Buttons');
    expect(near[0]?.translation).toBe('Arama düğmesi');
  });
});

describe('a name spelled with a lowercase first letter', () => {
  it('is not raised', async () => {
    const { carryCase } = await import('../src/glossary/key.ts');
    expect(carryCase('Ios App', 'ios app', 'iOS uygulaması')).toBe('iOS uygulaması');
    expect(carryCase('Search', 'search', 'ara')).toBe('Ara');
  });
});

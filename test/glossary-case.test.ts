import { describe, expect, it } from 'vitest';
import { applyGlossary } from '../src/glossary/match.ts';
import { openDb } from '../src/db/open.ts';
import { carryCase, carryVariant, sentenceStart, sourceHash } from '../src/glossary/key.ts';
import { findGlossarySuggestions, findTmSuggestions } from '../src/server/review.ts';

describe('carryVariant: the translation is raised to the unit source\'s case, never lowered', () => {
  it.each([
    ['Search', 'search', 'ara', 'Ara'],
    ['Search Button', 'search button', 'arama düğmesi', 'Arama düğmesi'],
    ['help center', 'Help Center', 'Yardım merkezi', 'Yardım merkezi'],
    ['Integrations', 'integrations', 'bütünleştirme', 'Bütünleştirme'],
    ['integrations', 'Integrations', 'Bütünleştirme', 'Bütünleştirme'],
    ['SEARCH', 'search', 'ara', 'Ara'],
    ['SEARCH', 'Search', 'Ara', 'Ara'],
    ['INSTALL NOW', 'install now', 'şimdi yükle', 'Şimdi yükle'],
    ['Install', 'install', 'yükle', 'Yükle'],
    ['install', 'Install', 'Yükle', 'Yükle'],
    ['Import', 'import', 'içe aktar', 'İçe aktar'],
    ['ignore', 'Ignore', 'Yok say', 'Yok say'],
    ['Image', 'image', 'ışık', 'Işık'],
    ['image', 'Image', 'Işık', 'Işık'],
    ['Imagine', 'imagine', 'ıslak', 'Islak'],
    ['imagine', 'Imagine', 'İsim', 'İsim'],
    ['social', 'Social', 'Sosyal', 'Sosyal'],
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

  it('an ALL CAPS unit is not shouted in Turkish', () => {
    expect(carryVariant('SAVE %s', 'Save %s', '%s kaydet')).toBe('%s kaydet');
    expect(carryVariant('SAVE %1$s', 'Save %1$s', '%1$s ve <b>kaydet</b> &amp; çık')).toBe(
      '%1$s ve <b>kaydet</b> &amp; çık',
    );
  });

  it('a capital unit only raises the first letter', () => {
    expect(carryVariant('A', 'a', 'b')).toBe('B');
    expect(carryVariant('SEARCH', 'SEARCH', 'ara')).toBe('ara');
  });

  it('carries edges and case together', () => {
    expect(carryVariant('Search...', 'search', 'ara')).toBe('Ara...');
    expect(carryVariant('search:', 'Search', 'Ara')).toBe('Ara:');
    expect(carryVariant('SEARCH!', 'search', 'ara')).toBe('Ara!');
  });

  it('a self-translated unit or acronym keeps the spelling of an ALL CAPS unit', () => {
    expect(carryVariant('%d GB', '%d gb', '%d gb')).toBe('%d GB');
    expect(carryVariant('ID:', 'id', 'id')).toBe('ID:');
    expect(carryVariant('FORUM', 'forum', 'forum')).toBe('Forum');
  });

  it('leaves the translation alone when the unit and entry sources are equal', () => {
    expect(carryCase('Search', 'Search', 'aRA')).toBe('aRA');
    expect(carryCase('Search.', 'Search', 'aRA')).toBe('aRA');
    expect(carryVariant('Search', 'Search', 'ara')).toBe('ara');
  });

  it('only raises the first letter; interior words keep the entry\'s casing', () => {
    expect(carryCase('Search Box', 'search box', 'arama Kutusu')).toBe('Arama Kutusu');
    expect(carryCase('search box', 'Search Box', 'Arama Kutusu')).toBe('Arama Kutusu');
  });

  it('never lowers, whatever the entry source\'s casing', () => {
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

  it('Sözlük: singular and plural, and an exact row reads in sentence case', () => {
    const { db, project, add } = setup();
    add('search', 'ara', 'verb');
    add('comment', 'yorum', 'noun', ['comments', 'yorumlar']);
    expect(findGlossarySuggestions(db, project, 'Search...').map((r) => r.translation)).toEqual(['Ara...']);
    expect(findGlossarySuggestions(db, project, 'search').map((r) => r.translation)).toEqual(['Ara']);
    const [row] = findGlossarySuggestions(db, project, 'Comment', 'Comments');
    expect(row).toMatchObject({ translation: 'Yorum', translationPlural: 'Yorumlar' });
    expect(row).not.toHaveProperty('sourcePlural');
  });

  it('Terim Bankası: a case variant is re-cased, a different wording is not', () => {
    const { db, project, add } = setup();
    add('Search Button', 'Arama düğmesi', null);
    const found = findTmSuggestions(db, project, 'search button');
    expect(found[0]).toMatchObject({ source: 'Search Button', translation: 'Arama düğmesi' });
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

describe('sentenceStart: Sözlük text reads as an interface text', () => {
  it.each([
    ['social', 'sosyal', 'Sosyal'],
    ['include', 'içe al', 'İçe al'],
    ['forum', 'forum', 'Forum'],
    ['Error', 'hata', 'Hata'],
    ['bbpress', 'bbPress', 'bbPress'],
    ['px', 'px', 'px'],
    ['l, F j', 'j F l', 'j F l'],
    ['wordpress.org', 'wordpress.org', 'wordpress.org'],
    ['email@example.com', 'email@example.com', 'email@example.com'],
    ['or', 'veya', 'veya'],
    ['%s block', '%s blok', '%s blok'],
    ['(no label)', '(etiket yok)', '(etiket yok)'],
    ['…and more', '…ve daha fazlası', '…ve daha fazlası'],
    ['px:', 'px:', 'px:'],
    ['#social', '#sosyal', '#Sosyal'],
    ['social...', 'sosyal...', 'Sosyal...'],
  ])('%j: %j reads %j', (source, translation, expected) => {
    expect(sentenceStart(source, translation)).toBe(expected);
  });

  it('a fill writes it for exact and variant matches, however the row is stored', () => {
    const db = openDb(':memory:');
    const tag = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    const project = Number(
      db.prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin','wp-plugins/y','u')`).run()
        .lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos) VALUES (?, 'social', ?, 'sosyal', 'owner', 'noun')`,
    ).run(sourceHash('social'), tag);
    const expected: Record<string, string> = {
      social: 'Sosyal',
      Social: 'Sosyal',
      SOCIAL: 'Sosyal',
      'social:': 'Sosyal:',
      'social ': 'Sosyal ',
      'social - ': 'Sosyal - ',
      'social -': 'Sosyal -',
      'social.': 'Sosyal.',
      'social...': 'Sosyal...',
      'social…': 'Sosyal…',
      'social,': 'Sosyal,',
      'Social: ': 'Sosyal: ',
      'SOCIAL:': 'Sosyal:',
      '#social': '#Sosyal',
    };
    const units = Object.keys(expected);
    units.forEach((msgid, index) =>
      db
        .prepare(`INSERT INTO translation_units (project_id, ordinal, msgid, source_hash, state) VALUES (?, ?, ?, ?, 'untranslated')`)
        .run(project, index, msgid, sourceHash(msgid)),
    );
    applyGlossary(db, project, { state: 'review' });
    const rows = db.prepare(`SELECT msgid, msgstr FROM translation_units`).all() as { msgid: string; msgstr: string }[];
    expect(Object.fromEntries(rows.map((row) => [row.msgid, row.msgstr]))).toEqual(expected);
  });
});

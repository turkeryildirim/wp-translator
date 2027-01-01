import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { bareEdges, bareTranslation, carryVariant, sourceHash, splitEdges, variantText } from '../src/glossary/key.ts';
import { applyGlossary } from '../src/glossary/match.ts';
import { judgeLocally, isDecided } from '../src/judge/verdict.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import { createEntry, updateEntry } from '../src/server/glossary.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/** Edge marks, agreement judged after carrying, own rows, and terms with several translations. */

describe('edge marks', () => {
  it.each([
    ['See more →', '', 'See more', ' →'],
    ['← Back', '← ', 'Back', ''],
    ['Visit ↗️', '', 'Visit', ' ↗️'],
    ['Visit ↗︎', '', 'Visit', ' ↗︎'],
    ['• Item', '• ', 'Item', ''],
    ['Loading&hellip;', '', 'Loading', '&hellip;'],
    ['Loading&#8230;', '', 'Loading', '&#8230;'],
    ['&mdash; Select &#8212;', '&mdash; ', 'Select', ' &#8212;'],
    ['&larr; Prev &rarr;', '&larr; ', 'Prev', ' &rarr;'],
    ['&raquo;More&#187;', '&raquo;', 'More', '&#187;'],
    ['#website', '#', 'website', ''],
    ['+ Add %s', '+ ', 'Add %s', ''],
    ['* required', '* ', 'required', ''],
    ['Undo?', '', 'Undo?', ''],
    ['#%s', '', '#%s', ''],
    ['#1', '', '#1', ''],
    ['### x', '### ', 'x', ''],
    ['**bold**', '', '**bold**', ''],
    ['C#', '', 'C#', ''],
    ['Name *', '', 'Name', ' *'],
    ['/a/', '', '/a/', ''],
    ['%@ $@', '', '%@ $@', ''],
    ['Save. ', '', 'Save. ', ''],
  ])('splits %j', (text, lead, core, trail) => {
    expect(splitEdges(text)).toEqual({ lead, core, trail });
  });

  it('puts the unit’s own entity and arrow bytes back', () => {
    expect(carryVariant('Read more &rarr;', 'Read more →', 'Devamını oku →')).toBe('Devamını oku &rarr;');
    expect(carryVariant('Loading&#8230;', 'Loading', 'Yükleniyor')).toBe('Yükleniyor&#8230;');
    expect(carryVariant('#website', 'website', 'web sitesi')).toBe('#web sitesi');
  });

  it('reads long runs of whitespace and marks in linear time', () => {
    const texts = [
      `a${' '.repeat(50_000)}b`,
      `${'. '.repeat(25_000)}a${' '.repeat(50_000)}.`,
      `#${' '.repeat(50_000)}a`,
    ];
    const started = performance.now();
    for (const text of texts) {
      variantText(text);
      splitEdges(text);
    }
    bareEdges(`a${'.'.repeat(20_000)}`);
    expect(performance.now() - started).toBeLessThan(1000);
  });
});

describe('what Sözlük stores of a text', () => {
  it.each([
    ['settings:', 'settings'],
    ['- settings :', 'settings'],
    ['settings )', 'settings'],
    ['&copy; settings', 'settings'],
    ['&quot;settings&quot;:', 'settings'],
    ['&#8220;settings&rdquo;', 'settings'],
    ['results for &#8220;%s&#8221;', 'results for &#8220;%s&#8221;'],
    ['you&rsquo;re', 'you&rsquo;re'],
    ['&#8594; settings', 'settings'],
    ['settings 🎉', 'settings'],
    ['/wp-admin/', '/wp-admin/'],
    ['###query###', '###query###'],
    ['search &hellip;', 'search'],
    ['read more &raquo;', 'read more'],
    ['&larr; older', 'older'],
    ['(optional):', 'optional'],
    ['"settings"', 'settings'],
    ['-- select --', 'select'],
    ['+ add rule', 'add rule'],
    ['size (px)', 'size (px)'],
    ['size (px):', 'size (px)'],
    ['"%s" deleted.', '"%s" deleted'],
    ['(a) or (b)', '(a) or (b)'],
    ['open at 9 a.m.', 'open at 9 a.m.'],
    ['.htaccess', '.htaccess'],
    ['-1', '-1'],
    ['undo?', 'undo?'],
    ['&mdash;', '&mdash;'],
    ['...', '...'],
    ['- >', '- >'],
    ['...and more', 'and more'],
    ['add to &lt;head&gt;', 'add to &lt;head&gt;'],
    ['next &gt;', 'next'],
    ['https://x.org/internationalization/', 'https://x.org/internationalization/'],
    ['internationalization /', 'internationalization'],
  ])('%j is %j', (text, core) => {
    const edges = bareEdges(text);
    expect(edges.core).toBe(core);
    expect(edges.lead + edges.core + edges.trail).toBe(text);
    expect(bareEdges(core).core).toBe(core);
  });

  it.each([
    ['status:', 'durum:', 'durum'],
    ['wait...', 'bekleyin…', 'bekleyin'],
    ['saved:', 'kaydedildi', 'kaydedildi'],
    ['mins', 'dk.', 'dk.'],
    ['mins:', 'dk.:', 'dk.'],
    ['mins:', 'dk.', 'dk.'],
    ['etc.', 'vb.', 'vb.'],
    ['inc.', 'A.Ş.', 'A.Ş.'],
    ['(px)', 'piksel (px)', 'piksel (px)'],
    ['[x]', 'kapat [x]', 'kapat [x]'],
    ['(optional)', '(isteğe bağlı)', 'isteğe bağlı'],
    ['...', '...', '...'],
  ])('the translation of %j loses what its source loses: %j → %j', (source, written, stored) => {
    expect(bareTranslation(source, written)).toBe(stored);
  });
});

let db: Db;
let tag: number;

const add = (
  source: string,
  translation: string,
  options: { pos?: string | null; official?: boolean; provenance?: string | null } = {},
): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, tag_id, translation, origin, pos, is_official, provenance)
         VALUES (?, ?, ?, ?, 'owner', ?, ?, ?)`,
      )
      .run(
        sourceHash(source),
        source,
        tag,
        translation,
        options.pos === undefined ? 'noun' : options.pos,
        options.official ? 1 : 0,
        options.provenance ?? null,
      ).lastInsertRowid,
  );

const project = (...msgids: string[]): number => {
  const catalogue: Catalogue = {
    headers: {},
    units: msgids.map((msgid, ordinal) => ({ ordinal, msgid }) as TranslationUnit),
  };
  const id = importProject(
    db,
    { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: `t${Math.random()}` },
    catalogue,
  );
  setProjectTags(db, id, [tag]);
  return id;
};

const msgstr = (id: number, msgid: string): string | null =>
  (
    db.prepare(`SELECT msgstr FROM translation_units WHERE project_id = ? AND msgid = ?`).get(id, msgid) as {
      msgstr: string | null;
    }
  ).msgstr;

const judge = (source: string, translation: string) => judgeLocally(db, { id: 1, source, translation });

beforeEach(() => {
  db = openDb(':memory:');
  tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
});

describe.each([
  ['Sözlük', 'noun'],
  ['Terim Bankası', null],
])('%s rows are compared after carrying', (_name, pos) => {
  it('fills IMAGE from image and Image alike', () => {
    add('image', 'görsel', { pos });
    if (pos === null) add('Image', 'Görsel', { pos });
    const id = project('IMAGE');

    expect(applyGlossary(db, id)).toEqual({ filled: 1, alternatives: 0, unmatched: 0 });
    expect(msgstr(id, 'IMAGE')).toBe('Görsel');
    expect(judge('IMAGE', 'Görsel')).toMatchObject({ verdict: 'exact', basis: 'glossary' });
  });

  it('counts one stored translation as agreement however its sources are cased', () => {
    add('no', 'Hayır', { pos });
    if (pos === null) add('No', 'Hayır', { pos });
    const id = project('no.');

    expect(applyGlossary(db, id).filled).toBe(1);
    expect(msgstr(id, 'no.')).toBe('Hayır.');
  });

  it('leaves real disagreement empty, and the queue undecided', () => {
    add('image', 'görsel', { pos });
    add('Image', 'Resim', { pos });
    const id = project('IMAGE.');

    expect(applyGlossary(db, id).unmatched).toBe(1);
    const result = judge('IMAGE.', pos === null ? 'Görsel.' : 'Şekil.')!;
    expect(isDecided(result)).toBe(false);
    expect(result).not.toHaveProperty('fallback');
    // Either translation of a Sözlük term is a right one.
    if (pos !== null) {
      for (const right of ['Görsel.', 'Resim.']) expect(judge('IMAGE.', right)).toMatchObject({ verdict: 'exact' });
    }
  });
});

describe('the owner’s own rows', () => {
  beforeEach(() => {
    add('image', 'resim', { official: true, provenance: 'wporg' });
    add('Image', 'Görsel', { official: true, provenance: 'manual' });
  });

  it('beat a purely official row on a new spelling', () => {
    const id = project('IMAGE');

    expect(applyGlossary(db, id)).toEqual({ filled: 1, alternatives: 1, unmatched: 0 });
    expect(msgstr(id, 'IMAGE')).toBe('Görsel');
  });

  it('are approved in the queue with any edge marks', () => {
    for (const mark of ['', '.', '...', ':']) {
      expect(judge(`IMAGE${mark}`, `Görsel${mark}`)).toMatchObject({ verdict: 'exact', basis: 'glossary' });
    }
  });

  it('come first among exact rows, official or not', () => {
    add('Post', 'Yazı', { official: true });
    add('Post', 'Gönderi', { official: true, provenance: 'project', pos: 'verb' });
    const id = project('Post');

    applyGlossary(db, id);
    expect(msgstr(id, 'Post')).toBe('Gönderi');
  });
});

describe('a term with several translations is the model’s to decide', () => {
  it('leaves several exact translations unfilled, without trying Terim Bankası', () => {
    add('Reply', 'Yanıt');
    add('Reply', 'Yanıtla', { pos: 'verb' });
    add('Reply', 'Cevap', { pos: null });
    const id = project('Reply');

    expect(applyGlossary(db, id)).toEqual({ filled: 0, alternatives: 0, unmatched: 1 });
  });

  it('leaves disagreeing variants unfilled, without trying Terim Bankası', () => {
    add('reply', 'yanıt');
    add('Reply', 'Yanıtla', { pos: 'verb' });
    add('REPLY.', 'CEVAP.', { pos: null });
    const id = project('REPLY.');

    expect(applyGlossary(db, id).unmatched).toBe(1);
  });

  it('leaves it in any casing and with any edge marks', () => {
    add('order', 'sıra');
    add('order', 'sipariş');
    const id = project('ORDER', 'Order:', 'Order…');

    expect(applyGlossary(db, id)).toEqual({ filled: 0, alternatives: 0, unmatched: 3 });
  });
});

describe('Sözlük uniqueness', () => {
  const entry = (sourceText: string, translation: string, pos = 'noun', tagId = tag) =>
    createEntry(db, { sourceText, translation, pos, tagId });

  it('takes the edge marks off and refuses a term it already has with other ones', () => {
    expect(entry('Settings:', 'Ayarlar:')).toMatchObject({ sourceText: 'settings', translation: 'ayarlar' });
    for (const again of ['settings', 'Settings...', '(SETTINGS)', 'settings &raquo;']) {
      expect(() => entry(again, 'Ayarlar')).toThrow(/sözlükte zaten var/);
    }
    const shapes = ['Settings:', 'SETTINGS…', '(settings)', '- settings : ', 'Settings &#9656;', '* Settings', 'Settings;', '&quot;Settings&quot;', '&copy; Settings'];
    const id = project(...shapes);
    applyGlossary(db, id);
    expect(shapes.map((msgid) => msgstr(id, msgid))).toEqual([
      'Ayarlar:', 'Ayarlar…', '(ayarlar)', '- Ayarlar : ', 'Ayarlar &#9656;', '* Ayarlar', 'Ayarlar;', '&quot;Ayarlar&quot;', '&copy; Ayarlar',
    ]);
  });

  it('puts marks around a translation that has a bracket of its own', () => {
    entry('(px)', 'piksel (px)');
    entry('mins:', 'dk.');
    const id = project('(px)', 'px', 'Mins');
    applyGlossary(db, id);
    expect(['(px)', 'px', 'Mins'].map((msgid) => msgstr(id, msgid))).toEqual(['(piksel (px))', 'Piksel (px)', 'Dk.']);
  });

  it('keeps terms apart whose leading mark belongs to the word', () => {
    entry('net', 'ağ');
    entry('.net', '.NET');
    const id = project('net', '.net');
    applyGlossary(db, id);
    expect([msgstr(id, 'net'), msgstr(id, '.net')]).toEqual(['Ağ', '.NET']);
    expect(judge('net', 'NET')).not.toMatchObject({ verdict: 'exact' });
  });

  it('allows another translation of a source, never the same one in another casing, part of speech or tag', () => {
    const other = Number(db.prepare(`INSERT INTO tags (name) VALUES ('u')`).run().lastInsertRowid);
    entry('item', 'öge');
    const second = entry('Item', 'Ürün');

    for (const again of [
      () => entry('ITEM', 'Öge'),
      () => entry('item', 'öge', 'verb'),
      () => entry('item', 'öge', 'noun', other),
      () => updateEntry(db, second.id, 'ÖGE'),
    ]) {
      expect(again).toThrow(/sözlükte zaten var/);
    }
  });
});

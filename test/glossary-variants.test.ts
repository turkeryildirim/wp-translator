import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { carryVariant, sourceHash, splitEdges, variantText } from '../src/glossary/key.ts';
import { applyGlossary } from '../src/glossary/match.ts';
import { judgeLocally, isDecided } from '../src/judge/verdict.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import { createEntry, updateEntry } from '../src/server/glossary.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/** Edge marks, agreement judged after carrying, own rows, and `ambiguous: 'skip'`. */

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
    ['### x', '', '### x', ''],
    ['**bold**', '', '**bold**', ''],
    ['C#', '', 'C#', ''],
    ['Name *', '', 'Name *', ''],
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
    expect(performance.now() - started).toBeLessThan(1000);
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
    const result = judge('IMAGE.', 'Görsel.')!;
    expect(isDecided(result)).toBe(false);
    expect(result).not.toHaveProperty('fallback');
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

  it('decide the queue verdict the same way, with every reading as evidence', () => {
    expect(judge('IMAGE', 'Görsel')).toMatchObject({ verdict: 'exact', basis: 'glossary' });
    expect(judge('IMAGE.', 'Görsel.')).toMatchObject({ verdict: 'exact', basis: 'glossary' });
    const other = judge('IMAGE.', 'Resim.') as { evidence: string[]; fallback?: { translation: string } };
    expect(other.fallback).toEqual({ translation: 'Görsel.' });
    expect(other.evidence.join(' ')).toContain('Resim');
  });

  it('come first among exact rows, official or not', () => {
    add('Post', 'Yazı', { official: true });
    add('Post', 'Gönderi', { official: true, provenance: 'project', pos: 'verb' });
    const id = project('Post');

    applyGlossary(db, id);
    expect(msgstr(id, 'Post')).toBe('Gönderi');
  });
});

describe("ambiguous: 'skip'", () => {
  it('leaves several exact translations unfilled, without trying Terim Bankası', () => {
    add('Reply', 'Yanıt');
    add('Reply', 'Yanıtla', { pos: 'verb' });
    add('Reply', 'Cevap', { pos: null });
    const id = project('Reply');

    expect(applyGlossary(db, id, { ambiguous: 'skip' })).toEqual({ filled: 0, alternatives: 0, unmatched: 1 });
    expect(applyGlossary(db, id).filled).toBe(1);
    expect(msgstr(id, 'Reply')).toBe('Yanıt');
  });

  it('leaves disagreeing variants unfilled, without trying Terim Bankası', () => {
    add('reply', 'yanıt');
    add('Reply', 'Yanıtla', { pos: 'verb' });
    add('REPLY.', 'CEVAP.', { pos: null });
    const id = project('REPLY.');

    expect(applyGlossary(db, id, { ambiguous: 'skip' }).unmatched).toBe(1);
    // Without it, Terim Bankası still has its turn.
    expect(applyGlossary(db, id).filled).toBe(1);
    expect(msgstr(id, 'REPLY.')).toBe('CEVAP.');
  });

  it('leaves a term with two translations to the model in any casing', () => {
    add('item', 'öge');
    add('item', 'ürün');
    const id = project('ITEM');

    expect(applyGlossary(db, id, { ambiguous: 'skip' }).unmatched).toBe(1);
  });

});

describe('Sözlük uniqueness', () => {
  const entry = (sourceText: string, translation: string, pos = 'noun', tagId = tag) =>
    createEntry(db, { sourceText, translation, pos, tagId });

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

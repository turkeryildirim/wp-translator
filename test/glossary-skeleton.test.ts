import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { applyGlossary, type GlossaryFrom } from '../src/glossary/match.ts';
import { skeletonOf, sourceHash } from '../src/glossary/key.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

let db: Db;
let tag: number;

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
});

const addEntry = (
  source: string,
  translation: string,
  options: { pos?: string | null; ignored?: boolean } = {},
): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, source_plural, tag_id, translation, translation_plural,
            origin, pos, is_official, ignored)
         VALUES (?, ?, NULL, ?, ?, NULL, 'owner', ?, 0, ?)`,
      )
      .run(
        sourceHash(source),
        source,
        tag,
        translation,
        options.pos === undefined ? null : options.pos,
        options.ignored ? 1 : 0,
      ).lastInsertRowid,
  );
const sozluk = (s: string, t: string) => addEntry(s, t, { pos: 'noun' });
const termbank = (s: string, t: string, ignored = false) => addEntry(s, t, { pos: null, ignored });

const project = (msgids: string[]): number => {
  const id = importProject(
    db,
    { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: `t${Math.random()}` },
    catalogue(msgids.map((msgid) => ({ msgid }))),
  );
  setProjectTags(db, id, [tag]);
  return id;
};

const unit = (projectId: number, msgid: string) =>
  db
    .prepare(
      `SELECT state, provenance, msgstr, suggestion, glossary_entry_id AS entryId
         FROM translation_units WHERE project_id = ? AND msgid = ?`,
    )
    .get(projectId, msgid) as {
    state: string;
    provenance: string | null;
    msgstr: string | null;
    suggestion: string | null;
    entryId: number | null;
  };

const run = (id: number, from: GlossaryFrom = 'all') => applyGlossary(db, id, { from });

beforeEach(() => {
  db = openDb(':memory:');
  tag = (db.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
});

describe('skeletonOf', () => {
  it.each([
    ['%s / %d', '%s %d'],
    ['%s@%d', '%s %d'],
    ['%1$s &#8211; %2$s', '%1$s %2$s'],
    ['(%s)', '%s'],
    [' %1$s — %2$s ', '%1$s %2$s'],
    ['%1$@ · %2$@', '%1$@ %2$@'],
  ])('%j is safe', (text, skeleton) => {
    expect(skeletonOf(text)).toBe(skeleton);
  });

  it.each(['%s%%', '100%', '$12', '%1$s #%2$s', '& %1$d %2$s', 'Search %s', '%d × %d', '0', '...', '', '%s + %d', '<b>%s</b>'])(
    '%j is not',
    (text) => {
      expect(skeletonOf(text)).toBeNull();
    },
  );
});

describe('edge-punctuation behaviour that already worked', () => {
  it('uses an exact entry', () => {
    sozluk('search', 'ara');
    const id = project(['search']);
    run(id);
    expect(unit(id, 'search').msgstr).toBe('ara');
  });

  it('carries the unit punctuation onto a bare entry', () => {
    sozluk('search', 'ara');
    const id = project(['search...', '(search)']);
    run(id);
    expect(unit(id, 'search...')).toMatchObject({ msgstr: 'ara...', state: 'review' });
    expect(unit(id, '(search)')).toMatchObject({ msgstr: '(ara)', state: 'review' });
  });

  it('drops punctuation the entry had and the unit lacks', () => {
    sozluk('search...', 'ara...');
    const id = project(['search']);
    run(id);
    expect(unit(id, 'search').msgstr).toBe('ara');
  });

  it('does not match an inflected form', () => {
    sozluk('search', 'ara');
    const id = project(['searches']);
    expect(run(id).filled).toBe(0);
    expect(unit(id, 'searches').state).toBe('untranslated');
  });
});

describe('skeleton match', () => {
  it.each([
    ['%s / %d', '%s - %d'],
    ['%s - %d', '%s/%d'],
    ['%s@%d', '%s %d'],
  ])('fills %j from a store holding only %j, in review, with the unit own text', (msgid, stored) => {
    const entry = sozluk(stored, stored);
    const id = project([msgid]);
    run(id);
    expect(unit(id, msgid)).toMatchObject({
      msgstr: msgid,
      state: 'review',
      provenance: 'glossary',
      suggestion: null,
      entryId: entry,
    });
  });

  it('records the lowest-id identity row', () => {
    sozluk('%s / %d', 'x %s %d');
    const first = sozluk('%s - %d', '%s - %d');
    sozluk('%s | %d', '%s | %d');
    const id = project(['%s: %d']);
    run(id);
    expect(unit(id, '%s: %d').entryId).toBe(first);
  });

  it('is blocked by a row that reorders placeholders', () => {
    sozluk('%1$s %2$s', '%2$s %1$s');
    sozluk('%1$s - %2$s', '%1$s - %2$s');
    const id = project(['%1$s / %2$s']);
    expect(run(id).filled).toBe(0);
    expect(unit(id, '%1$s / %2$s').state).toBe('untranslated');
  });

  it('needs identity evidence', () => {
    sozluk('%s - %d', '%s ve %d');
    const id = project(['%s / %d']);
    run(id);
    expect(unit(id, '%s / %d').state).toBe('untranslated');
  });

  it('needs the same skeleton', () => {
    sozluk('%s / %d', '%s / %d');
    const id = project(['%d / %d']);
    run(id);
    expect(unit(id, '%d / %d').state).toBe('untranslated');
  });

  it('uses Sözlük before Terim Bankası', () => {
    termbank('%s - %d', '%s - %d');
    const owner = sozluk('%s/%d', '%s/%d');
    const id = project(['%s / %d']);
    run(id);
    expect(unit(id, '%s / %d').entryId).toBe(owner);
  });

  it('fills from Terim Bankası alone, never from an ignored row', () => {
    const entry = termbank('%s - %d', '%s - %d');
    const ignored = project(['%s / %d']);
    db.prepare(`UPDATE glossary_entries SET ignored = 1 WHERE id = ?`).run(entry);
    run(ignored);
    expect(unit(ignored, '%s / %d').state).toBe('untranslated');

    db.prepare(`UPDATE glossary_entries SET ignored = 0 WHERE id = ?`).run(entry);
    run(ignored);
    expect(unit(ignored, '%s / %d')).toMatchObject({ msgstr: '%s / %d', state: 'review', entryId: entry });
  });

  it('respects the from option', () => {
    sozluk('%s - %d', '%s - %d');
    const id = project(['%s / %d']);
    run(id, 'termbank');
    expect(unit(id, '%s / %d').state).toBe('untranslated');
    run(id, 'sozluk');
    expect(unit(id, '%s / %d').state).toBe('review');
  });

  it('lets an exact entry win over the skeleton step', () => {
    sozluk('%s%%', '%%%s');
    sozluk('%s %d', '%s %d');
    const id = project(['%s%%']);
    run(id);
    expect(unit(id, '%s%%').msgstr).toBe('%%%s');
  });

  it('never guesses the unsafe shapes', () => {
    sozluk('%s %d', '%s %d');
    const id = project(['%s%%', '%1$s #%2$s', 'Search %s']);
    expect(run(id).filled).toBe(0);
  });
});

import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { createTag, mergeTags, previewMerge, saveStyleRule } from '../src/server/tags.ts';
import { HttpError } from '../src/server/errors.ts';

let db: Db;
let from: number;
let to: number;

interface Entry {
  source: string;
  translation: string;
  tag: number;
  pos?: string | null;
  plural?: string | null;
  note?: string | null;
  origin?: 'owner' | 'trusted';
  official?: number;
}

const add = (e: Entry): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, tag_id, translation, translation_plural, pos, note, origin, is_official)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sourceHash(e.source, undefined),
        e.source,
        e.tag,
        e.translation,
        e.plural ?? null,
        e.pos ?? null,
        e.note ?? null,
        e.origin ?? 'owner',
        e.official ?? 0,
      ).lastInsertRowid,
  );

const translationsIn = (tag: number): string[] =>
  (db.prepare(`SELECT translation FROM glossary_entries WHERE tag_id = ? ORDER BY translation`).all(tag) as { translation: string }[]).map(
    (r) => r.translation,
  );

beforeEach(() => {
  db = openDb(':memory:');
  from = createTag(db, 'woocommerce');
  to = createTag(db, 'genel');
});

describe('merging tags', () => {
  it('moves a second reading of the same source instead of calling it a collision', () => {
    // Same source, different wording: two readings, both valid. The pre-migration-8
    // key treated them as one and deleted the owner's.
    add({ source: 'Post', translation: 'Yazı', tag: to });
    add({ source: 'Post', translation: 'Gönderi', tag: from, origin: 'owner' });

    expect(previewMerge(db, from, to)).toMatchObject({ moving: 1, colliding: 0 });
    mergeTags(db, from, to);

    expect(translationsIn(to)).toEqual(['Gönderi', 'Yazı']);
  });

  it('has a preview that always adds up to the source tag total', () => {
    add({ source: 'A', translation: 'a', tag: to });
    add({ source: 'A', translation: 'a2', tag: to });
    add({ source: 'A', translation: 'a', tag: from });
    add({ source: 'A', translation: 'a2', tag: from });
    add({ source: 'B', translation: 'b', tag: from });
    add({ source: 'Run', translation: 'koş', tag: from, pos: 'verb' });
    add({ source: 'Run', translation: 'koşu', tag: to, pos: 'noun' });

    const preview = previewMerge(db, from, to);
    const total = (db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ?`).get(from) as { n: number }).n;

    // A join count would say 4 here (2 sources x 2 readings in the target).
    expect(preview.colliding).toBe(2);
    expect(preview.moving + preview.colliding).toBe(total);
    expect(mergeTags(db, from, to)).toMatchObject({ moving: 2, colliding: 2 });
  });

  it('treats memory rows with a different plural form as different readings', () => {
    add({ source: 'File', translation: 'Dosya', plural: null, tag: to });
    add({ source: 'File', translation: 'Dosya', plural: 'Dosyalar', tag: from });

    expect(previewMerge(db, from, to).colliding).toBe(0);
  });

  it('never finds colliding terms: they are unique whatever their tag', () => {
    add({ source: 'Run', translation: 'koş', tag: to, pos: 'verb' });
    add({ source: 'Run', translation: 'koşu', tag: from, pos: 'noun' });

    expect(previewMerge(db, from, to).colliding).toBe(0);
    expect(() => mergeTags(db, from, to)).not.toThrow();
  });

  it('moves vouches, contexts and unit links onto the surviving row before deleting a duplicate', () => {
    const source = db.prepare(`INSERT INTO trusted_sources (translate_url, project_path, family) VALUES ('u', 'wp-plugins/x', 'plugin')`).run();
    const sourceId = Number(source.lastInsertRowid);
    const keep = add({ source: 'Save', translation: 'Kaydet', tag: to });
    const drop = add({ source: 'Save', translation: 'Kaydet', tag: from });
    db.prepare(`INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id) VALUES (?, ?, 'Kaydet', 7)`).run(drop, sourceId);
    db.prepare(`INSERT INTO glossary_entry_contexts (entry_id, msgctxt) VALUES (?, 'button')`).run(drop);
    const project = db.prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin', 'p', 'pu')`).run();
    db.prepare(
      `INSERT INTO translation_units (project_id, ordinal, source_hash, msgid, glossary_entry_id)
       VALUES (?, 0, ?, 'Save', ?)`,
    ).run(Number(project.lastInsertRowid), sourceHash('Save', undefined), drop);

    mergeTags(db, from, to);

    expect(db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE id = ?`).get(drop)).toEqual({ n: 0 });
    expect(db.prepare(`SELECT entry_id, last_seen_sync_id FROM glossary_entry_sources`).all()).toEqual([
      { entry_id: keep, last_seen_sync_id: 7 },
    ]);
    expect(db.prepare(`SELECT entry_id, msgctxt FROM glossary_entry_contexts`).all()).toEqual([
      { entry_id: keep, msgctxt: 'button' },
    ]);
    expect(db.prepare(`SELECT glossary_entry_id AS id FROM translation_units`).get()).toEqual({ id: keep });
  });

  it('keeps the target row\'s attributes under keep-target and takes the source\'s under take-source', () => {
    const attributes = () =>
      db.prepare(`SELECT note, origin, is_official AS official FROM glossary_entries WHERE tag_id = ?`).get(to);

    add({ source: 'Save', translation: 'Kaydet', tag: to, note: 'hedef', origin: 'trusted', official: 0 });
    add({ source: 'Save', translation: 'Kaydet', tag: from, note: 'kaynak', origin: 'owner', official: 1 });
    mergeTags(db, from, to, 'keep-target');
    expect(attributes()).toEqual({ note: 'hedef', origin: 'trusted', official: 0 });

    db = openDb(':memory:');
    from = createTag(db, 'a');
    to = createTag(db, 'b');
    add({ source: 'Save', translation: 'Kaydet', tag: to, note: 'hedef', origin: 'trusted', official: 0 });
    add({ source: 'Save', translation: 'Kaydet', tag: from, note: 'kaynak', origin: 'owner', official: 1 });
    mergeTags(db, from, to, 'take-source');
    expect(attributes()).toEqual({ note: 'kaynak', origin: 'owner', official: 1 });
  });

  it('appends the merged tag\'s style guide under a line naming it, dropping nothing', () => {
    saveStyleRule(db, to, 'Hedef üslup');
    saveStyleRule(db, from, 'Kaynak üslup');

    expect(previewMerge(db, from, to)).toMatchObject({ styleGuide: 'merged' });
    expect(mergeTags(db, from, to)).toMatchObject({ styleGuide: 'merged' });

    const body = (db.prepare(`SELECT body FROM style_rules WHERE tag_id = ?`).get(to) as { body: string }).body;
    expect(body.startsWith('Hedef üslup')).toBe(true);
    expect(body).toContain('woocommerce');
    expect(body).toContain('Kaynak üslup');
    expect(body.indexOf('Hedef üslup')).toBeLessThan(body.indexOf('Kaynak üslup'));
    expect(db.prepare(`SELECT count(*) AS n FROM style_rules WHERE tag_id IS NOT NULL`).get()).toEqual({ n: 1 });
  });

  it('gives the target the merged guide when it had none, and leaves no orphan', () => {
    saveStyleRule(db, from, 'Kaynak üslup');
    expect(mergeTags(db, from, to)).toMatchObject({ styleGuide: 'merged' });

    const rows = db.prepare(`SELECT tag_id, body FROM style_rules WHERE tag_id IS NOT NULL`).all() as {
      tag_id: number;
      body: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.tag_id).toBe(to);
    expect(rows[0]!.body).toContain('Kaynak üslup');
  });

  it('reports no style change when no merged tag has a guide', () => {
    saveStyleRule(db, to, 'Hedef');
    saveStyleRule(db, from, '   ');
    expect(mergeTags(db, from, to)).toMatchObject({ styleGuide: 'none' });
    expect(db.prepare(`SELECT body FROM style_rules WHERE tag_id = ?`).get(to)).toEqual({ body: 'Hedef' });
  });

  it('previews without changing anything, even into a new tag name', () => {
    add({ source: 'Save', translation: 'Kaydet', tag: from });
    const preview = previewMerge(db, [from], { name: 'yeni' });
    expect(preview).toMatchObject({ moving: 1, colliding: 0 });
    expect(db.prepare(`SELECT count(*) AS n FROM tags WHERE name = 'yeni'`).get()).toEqual({ n: 0 });
    expect(translationsIn(from)).toEqual(['Kaydet']);
  });

  it('answers 404 for a missing tag and 400 for merging into itself', () => {
    expect(() => previewMerge(db, from, 9999)).toThrow(HttpError);
    expect(() => previewMerge(db, from, 9999)).toThrow(/bulunamadı/);
    expect.assertions(3);
    try {
      previewMerge(db, from, from);
    } catch (error) {
      expect((error as HttpError).status).toBe(400);
    }
  });
});

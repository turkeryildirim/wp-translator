import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { HttpError } from '../src/server/errors.ts';
import { createTag, deleteTag, renameTag } from '../src/server/tags.ts';

describe('tag management', () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(':memory:');
  });

  it('creates and renames a tag', () => {
    const id = createTag(db, 'WooCommerce');
    expect(id).toBeGreaterThan(0);

    renameTag(db, id, 'woo');
    const row = db.prepare('SELECT name FROM tags WHERE id = ?').get(id) as { name: string };
    expect(row.name).toBe('woo');
  });

  it('answers a name clash with a 400 Turkish message, not a SQLite error', () => {
    const a = createTag(db, 'forms');
    const b = createTag(db, 'seo');

    for (const attempt of [() => createTag(db, 'FORMS'), () => renameTag(db, b, 'Forms')]) {
      try {
        attempt();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(HttpError);
        expect((error as HttpError).status).toBe(400);
        expect((error as HttpError).message).toMatch(/zaten var/);
      }
    }
    // Renaming a tag to its own name (or only its case) is not a clash.
    expect(() => renameTag(db, a, 'Forms')).not.toThrow();
  });

  it('deletes an empty tag without issue', () => {
    const id = createTag(db, 'empty-tag');
    deleteTag(db, id);
    expect(db.prepare('SELECT count(*) AS n FROM tags WHERE id = ?').get(id)).toEqual({ n: 0 });
  });

  it('refuses to delete a tag a Terim Bankası row uses, with 409 and the count', () => {
    const id = createTag(db, 'used-tag');
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
       VALUES ('hash123', 'Hello', ?, 'Merhaba', 'owner')`,
    ).run(id);

    try {
      deleteTag(db, id);
      expect.unreachable();
    } catch (error) {
      expect((error as HttpError).status).toBe(409);
      expect((error as HttpError).message).toMatch(/1 Terim Bankası girdisi/);
    }
    expect(db.prepare('SELECT count(*) AS n FROM tags WHERE id = ?').get(id)).toEqual({ n: 1 });
  });
});

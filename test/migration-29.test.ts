import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { variantKeyOf } from '../src/ai/translationMemory.ts';
import { openDb, type Db } from '../src/db/open.ts';
import { latestVersion } from '../src/db/migrations.ts';
import { sourceHash, sourceVariantHash } from '../src/glossary/key.ts';
import { defaultTagId } from '../src/server/sources.ts';

let dir: string;
let path: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wpt-mig29-'));
  path = join(dir, 'db.sqlite');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A version-28 database: the term key still holds the tag. */
const version28 = (): Db => {
  const db = openDb(path);
  db.exec(`
    DROP INDEX idx_glossary_term_key;
    CREATE UNIQUE INDEX idx_glossary_term_key
      ON glossary_entries (source_hash, pos, translation, tag_id) WHERE pos IS NOT NULL;
    INSERT INTO tags (id, name) VALUES (101, 'a'), (102, 'b'), (103, 'c');
  `);
  db.pragma('user_version = 28');
  return db;
};

describe('migration 29', () => {
  it('merges cross-tag duplicates into the own row, keeping what pointed at the others', () => {
    const first = version28();
    const add = (
      id: number,
      tag: number,
      over: { translation?: string; pos?: string | null; official?: number; provenance?: string | null; note?: string | null; plural?: string | null } = {},
    ) =>
      first
        .prepare(
          `INSERT INTO glossary_entries
             (id, source_hash, source_text, tag_id, translation, translation_plural, pos, note, origin, is_official, provenance)
           VALUES (?, ?, 'Reply', ?, ?, ?, ?, ?, 'owner', ?, ?)`,
        )
        .run(
          id,
          sourceHash('Reply'),
          tag,
          over.translation ?? 'Yanıt',
          over.plural ?? null,
          over.pos === undefined ? 'noun' : over.pos,
          over.note ?? null,
          over.official ?? 0,
          over.provenance === undefined ? null : over.provenance,
        );
    // The official row has the lower id; the own one survives all the same.
    add(1, 101, { official: 1, provenance: 'wporg', note: 'resmi', plural: 'Yanıtlar' });
    add(2, 102, { provenance: null, note: 'benim' });
    add(3, 103, { official: 1, note: 'resmi' });
    add(4, 101, { translation: 'Cevap' });
    add(5, 102, { pos: 'verb' });
    add(6, 101, { pos: null });
    add(7, 102, { pos: null });
    first.exec(`
      INSERT INTO trusted_sources (id, translate_url, project_path, family) VALUES (901, 'u1', 'wp-plugins/x', 'plugin');
      INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id)
        VALUES (1, 901, 'Yanıt', 9), (2, 901, 'Yanıt', 3);
      INSERT INTO glossary_entry_contexts (entry_id, msgctxt) VALUES (3, 'button'), (2, 'button');
      INSERT INTO projects (id, family, project_path, translate_url) VALUES (901, 'plugin', 'p', 'pu');
      INSERT INTO translation_units (project_id, ordinal, source_hash, msgid, glossary_entry_id)
        VALUES (901, 0, 'x', 'Reply', 1);
    `);
    const memory = first.prepare(
      `INSERT INTO ai_memory (kind, key_hash, rules_hash, source_text, question, answer, variant_hash)
       VALUES ('translation', ?, 'r', ?, '{}', '{}', 'old')`,
    );
    memory.run('k1', 'Undo?');
    memory.run('k2', 'Undo.');
    first.close();

    const db = openDb(path);
    expect(db.pragma('user_version', { simple: true })).toBe(latestVersion);
    expect(db.prepare(`SELECT id FROM glossary_entries ORDER BY id`).pluck().all()).toEqual([2, 4, 6, 7]); // 5 (a verb) goes with migration 31
    expect(
      db
        .prepare(
          `SELECT tag_id AS tag, is_official AS official, provenance, note, translation_plural AS plural
             FROM glossary_entries WHERE id = 2`,
        )
        .get(),
    ).toEqual({ tag: defaultTagId(db), official: 0, provenance: 'manual', note: 'benim\nresmi', plural: null });
    expect(db.prepare(`SELECT entry_id, last_seen_sync_id AS seen FROM glossary_entry_sources`).all()).toEqual([
      { entry_id: 2, seen: 9 },
    ]);
    expect(db.prepare(`SELECT entry_id, msgctxt FROM glossary_entry_contexts`).all()).toEqual([
      { entry_id: 2, msgctxt: 'button' },
    ]);
    expect(db.prepare(`SELECT glossary_entry_id FROM translation_units`).pluck().get()).toBe(2);
    expect(db.prepare(`SELECT variant_hash FROM ai_memory ORDER BY key_hash`).pluck().all()).toEqual([null, variantKeyOf({ i: 0, s: 'Undo' })]); // migration 32 renews it
    expect(() =>
      db
        .prepare(
          `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin)
           VALUES (?, 'reply', 103, 'Yanıt', 'noun', 'owner')`,
        )
        .run(sourceHash('Reply')),
    ).toThrow(/UNIQUE/);
    db.close();
  });

  it('rebuilds the variant indexes and runs quickly on a large glossary', () => {
    const first = version28();
    const insert = first.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, note, origin)
       VALUES (?, ?, ?, 't', ?, ?, 'owner')`,
    );
    first.transaction(() => {
      for (let n = 0; n < 11_000; n += 1) {
        const source = `#word ${n % 8_000} →`;
        insert.run(sourceHash(source), source, 101 + Math.floor(n / 8_000), n % 2 ? 'noun' : null, `n${n}`);
      }
    })();
    first.close();

    const started = performance.now();
    const db = openDb(path);
    expect(performance.now() - started).toBeLessThan(3_000);
    const found = db
      .prepare(
        `SELECT count(*) FROM glossary_entries INDEXED BY idx_glossary_term_variant
          WHERE source_variant_hash(source_text, NULL) = ? AND pos IS NOT NULL`,
      )
      .pluck()
      .get(sourceVariantHash('word 1', null));
    expect(found).toBe(1);
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.close();
  });
});

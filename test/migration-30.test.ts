import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wpt-m30-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('Sözlük stands on its own: own terms replace official ones, the rest are kept as own', () => {
  const path = join(dir, 'db.sqlite');
  const before = openDb(path);
  const tag = before.prepare(`SELECT id FROM tags LIMIT 1`).pluck().get();
  const add = (source: string, translation: string, official: number, provenance: string | null, pos: string | null = 'noun'): void => {
    before
      .prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin, is_official, provenance)
         VALUES (?, ?, ?, ?, ?, 'owner', ?, ?)`,
      )
      .run(sourceHash(source), source, tag, translation, pos, official, provenance);
  };
  add('login', 'giriş', 1, 'wporg');
  add('Login:', 'Giriş yap:', 0, 'manual');
  add('footer', 'alt kısım', 1, 'wporg');
  add('header', 'başlık', 1, null);
  add('header', 'üst kısım', 1, 'wporg');
  add('widget', 'bileşen', 1, 'manual');
  add('Footer', 'Alt bilgi', 0, null, null);
  before.pragma('user_version = 29');
  before.close();

  const db = openDb(path);
  expect(
    db.prepare(`SELECT source_text, translation, is_official, provenance FROM glossary_entries WHERE pos IS NOT NULL ORDER BY id`).raw().all(),
  ).toEqual([
    ['login:', 'giriş yap:', 0, 'manual'],
    ['footer', 'alt kısım', 0, 'wporg'],
    ['header', 'başlık', 0, 'wporg'],
    ['header', 'üst kısım', 0, 'wporg'],
    ['widget', 'bileşen', 0, 'manual'],
  ]);
  expect(db.prepare(`SELECT count(*) FROM glossary_entries WHERE pos IS NULL`).pluck().get()).toBe(1);
  db.close();
});

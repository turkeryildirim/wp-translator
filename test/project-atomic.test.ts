import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { importProject } from '../src/project/import.ts';
import { createTag } from '../src/server/tags.ts';
import { listUnits } from '../src/server/review.ts';
import { addProject, bulkApprove, importSourcesToProjects } from '../src/server/projects.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

vi.mock('../src/wporg/fetch.ts', () => ({
  fetchExport: vi.fn(async () => 'msgid ""\nmsgstr ""\n"Language: tr\\n"\n\nmsgid "Save"\nmsgstr "Kaydet"\n\nmsgid "Cancel"\nmsgstr ""\n'),
  RateLimited: class extends Error {},
}));
vi.mock('../src/wporg/metadata.ts', () => ({
  fetchMetadata: vi.fn(async () => ({ name: 'Plugin', description: 'd', readme: 'r', tags: ['x'] })),
}));

const URL = 'https://translate.wordpress.org/projects/wp-plugins/some-plugin/dev/tr/default/';
let db: Db;

const count = (table: string): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(() => {
  db = openDb(':memory:');
});

describe('adding a project', () => {
  it('leaves nothing behind when a tag id is invalid, and a retry then succeeds', async () => {
    await expect(addProject(db, URL, [9999])).rejects.toThrow(/Geçersiz etiket/);

    expect(count('projects')).toBe(0);
    expect(count('translation_units')).toBe(0);
    expect(count('project_tags')).toBe(0);

    // Not refused as "already added".
    const tag = createTag(db, 'woo');
    const added = await addProject(db, URL, [tag]);
    expect(added.strings).toBe(2);
    expect(count('project_tags')).toBe(1);
    expect(db.prepare(`SELECT description, readme FROM projects`).get()).toEqual({ description: 'd', readme: 'r' });
  });

  it('rolls everything back when a later write fails', async () => {
    // The metadata write comes after the project, its units and its tags.
    db.exec(`CREATE TRIGGER boom BEFORE UPDATE ON projects BEGIN SELECT RAISE(ABORT, 'boom'); END`);

    await expect(addProject(db, URL, [createTag(db, 'woo')])).rejects.toThrow(/boom/);

    expect(count('projects')).toBe(0);
    expect(count('translation_units')).toBe(0);
    expect(count('project_tags')).toBe(0);
  });

  it('adds trusted sources as one unit each', async () => {
    const tag = createTag(db, 'woo');
    const source = db
      .prepare(`INSERT INTO trusted_sources (translate_url, project_path, family) VALUES (?, 'wp-plugins/some-plugin', 'plugin')`)
      .run(URL);
    db.prepare(`INSERT INTO trusted_source_tags (trusted_source_id, tag_id) VALUES (?, ?)`).run(Number(source.lastInsertRowid), tag);
    // A tag removed between reading it and writing it must not leave a project.
    db.pragma('foreign_keys = OFF');
    db.prepare(`UPDATE trusted_source_tags SET tag_id = 9999`).run();
    db.pragma('foreign_keys = ON');

    const result = await importSourcesToProjects(db, [Number(source.lastInsertRowid)]);

    expect(result.errors).toHaveLength(1);
    expect(count('projects')).toBe(0);
  });
});

describe('bulk approve', () => {
  const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
    headers: {},
    units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
  });

  it('moves units to ok, not merely to review', () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'p', translateUrl: 'p' },
      catalogue([
        { msgid: 'A', msgstr: 'a' },
        { msgid: 'B', msgstr: 'b' },
        { msgid: 'Use %1$s and %2$s', msgstr: 'Yalnızca %s kullan' },
      ]),
    );
    db.prepare(`UPDATE translation_units SET state = 'review'`).run();
    const ids = listUnits(db, projectId).rows.map((row) => row.id);

    expect(bulkApprove(db, ids)).toEqual({ approved: 2, refused: 1 });
    expect(
      db.prepare(`SELECT msgid, state FROM translation_units ORDER BY ordinal`).all(),
    ).toEqual([
      { msgid: 'A', state: 'ok' },
      { msgid: 'B', state: 'ok' },
      { msgid: 'Use %1$s and %2$s', state: 'review' },
    ]);
  });

  it('does not report an empty translation as approved', () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'p', translateUrl: 'p' },
      catalogue([{ msgid: 'A' }]),
    );
    const ids = listUnits(db, projectId).rows.map((row) => row.id);
    expect(bulkApprove(db, ids)).toEqual({ approved: 0, refused: 1 });
  });
});

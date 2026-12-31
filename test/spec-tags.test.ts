import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject } from '../src/project/import.ts';
import { startServer } from '../src/server/http.ts';
import { defaultTagId, listSources, setSourceTags } from '../src/server/sources.ts';
import type { Catalogue } from '../src/po/types.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;

const call = async (method: string, path: string, body?: unknown) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

const catalogue: Catalogue = { headers: {}, units: [{ ordinal: 0, msgid: 'Save' } as never] };
let seq = 0;
const project = (): number =>
  importProject(db, { family: 'plugin', projectPath: `p${++seq}`, translateUrl: `u${seq}` }, catalogue);
const tagProject = (projectId: number, tagId: number) =>
  db.prepare(`INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)`).run(projectId, tagId);
const row = (tag: number, source: string, translation: string, pos: string | null): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin)
         VALUES (?, ?, ?, ?, ?, 'owner')`,
      )
      .run(sourceHash(source, undefined), source, tag, translation, pos).lastInsertRowid,
  );
const newTag = async (name: string): Promise<number> => (await call('POST', '/api/tags', { name })).body.id;
const count = (sql: string, ...args: unknown[]): number =>
  (db.prepare(sql).get(...args) as { n: number }).n;

beforeAll(async () => {
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  db.close();
});

describe('tags over HTTP', () => {
  it('creates a tag and lists it with its usage', async () => {
    const created = await call('POST', '/api/tags', { name: 'Forms' });
    expect(created.status).toBe(200);
    const list = (await call('GET', '/api/tags')).body as any[];
    expect(list.find((t) => t.id === created.body.id)).toMatchObject({
      name: 'forms',
      entries: 0,
      memoryEntries: 0,
      termEntries: 0,
      projects: 0,
      sources: 0,
    });
  });

  it('renames a tag, and a name clash is a 400 with a Turkish message on create and rename', async () => {
    const id = await newTag('analytics');
    expect((await call('POST', `/api/tags/${id}`, { name: 'Analitik' })).status).toBe(200);
    expect(((await call('GET', '/api/tags')).body as any[]).some((t) => t.name === 'analitik')).toBe(true);

    const other = await newTag('seo');
    const rename = await call('POST', `/api/tags/${other}`, { name: 'ANALİTİK' });
    expect(rename.status).toBe(400);
    expect(rename.body.error).toMatch(/zaten var/);
    expect(rename.body.error).not.toMatch(/SQLITE|UNIQUE/i);

    const create = await call('POST', '/api/tags', { name: 'Seo' });
    expect(create.status).toBe(400);
    expect(create.body.error).toMatch(/zaten var/);
  });

  it('deletes a tag only projects use: detaches projects, drops its rule, moves Sözlük rows to the default tag', async () => {
    const tag = await newTag('only-projects');
    const first = project();
    const second = project();
    tagProject(first, tag);
    tagProject(second, tag);
    await call('POST', '/api/style-rules', { tagId: tag, body: 'kural' });

    const def = defaultTagId(db);
    const moved = row(tag, 'Archive', 'Arşiv', 'noun');
    row(tag, 'Post', 'Gönderi', 'noun'); // a second reading beside the default tag's
    const kept = row(def, 'Post', 'Yazı', 'noun');

    const res = await call('DELETE', `/api/tags/${tag}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ detachedProjects: 2, movedEntries: 2, droppedDuplicates: 0 });

    expect(count(`SELECT count(*) AS n FROM tags WHERE id = ?`, tag)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM project_tags WHERE tag_id = ?`, tag)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM style_rules WHERE tag_id = ?`, tag)).toBe(0);
    expect(count(`SELECT count(*) AS n FROM projects WHERE id IN (?, ?)`, first, second)).toBe(2);
    expect(db.prepare(`SELECT tag_id FROM glossary_entries WHERE id = ?`).get(moved)).toEqual({ tag_id: def });
    // The same Sözlük row cannot sit under two tags, so nothing is dropped.
    expect(count(`SELECT count(*) AS n FROM glossary_entries WHERE id = ?`, kept)).toBe(1);
    expect(count(`SELECT count(*) AS n FROM glossary_entries WHERE source_text = 'Post' AND tag_id = ?`, def)).toBe(2);
  });

  it('refuses (409) to delete a tag a trusted project uses, and says how many', async () => {
    const tag = await newTag('full-by-source');
    setSourceTags(db, listSources(db)[0]!.id, [tag]);
    const res = await call('DELETE', `/api/tags/${tag}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/1 güvenilir proje/);
    expect(count(`SELECT count(*) AS n FROM tags WHERE id = ?`, tag)).toBe(1);
  });

  it('refuses (409) to delete a tag a Terim Bankası row carries, and says how many', async () => {
    const tag = await newTag('full-by-memory');
    row(tag, 'Memory one', 'Bellek bir', null);
    row(tag, 'Memory two', 'Bellek iki', null);
    const res = await call('DELETE', `/api/tags/${tag}`);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/2 Terim Bankası girdisi/);
    expect(count(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ?`, tag)).toBe(2);
  });

  it('ignores the removed force parameter: a full tag still is not deleted', async () => {
    const tag = await newTag('force-me');
    row(tag, 'Force', 'Zorla', null);
    expect((await call('DELETE', `/api/tags/${tag}?force=true`)).status).toBe(409);
  });
});

describe('merging tags over HTTP', () => {
  it('merges two tags into an existing target: projects, trusted sources and rows move, styles concatenate, sources vanish', async () => {
    const a = await newTag('merge-a');
    const b = await newTag('merge-b');
    const target = await newTag('merge-target');
    const pa = project();
    const pb = project();
    tagProject(pa, a);
    tagProject(pb, b);
    tagProject(pb, a); // in both: must not duplicate
    const [s1, s2] = listSources(db);
    setSourceTags(db, s1!.id, [a]);
    setSourceTags(db, s2!.id, [b]);
    row(a, 'Alpha', 'Alfa', null);
    row(b, 'Beta', 'Beta', 'noun');
    await call('POST', '/api/style-rules', { tagId: target, body: 'Hedef metin' });
    await call('POST', '/api/style-rules', { tagId: a, body: 'A metni' });
    await call('POST', '/api/style-rules', { tagId: b, body: 'B metni' });

    const preview = await call('POST', '/api/tags/merge', { from: [a, b], to: target, preview: true });
    expect(preview.status).toBe(200);
    expect(preview.body).toMatchObject({ moving: 2, colliding: 0, projects: 2, sources: 2, styleGuide: 'merged' });
    expect(count(`SELECT count(*) AS n FROM tags WHERE id IN (?, ?)`, a, b)).toBe(2); // preview changed nothing

    const res = await call('POST', '/api/tags/merge', { from: [a, b], to: target, policy: 'keep-target' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ targetId: target, merged: 2, projects: 2, sources: 2 });

    expect(count(`SELECT count(*) AS n FROM tags WHERE id IN (?, ?)`, a, b)).toBe(0);
    const projectsOf = (db.prepare(`SELECT project_id AS id FROM project_tags WHERE tag_id = ? ORDER BY 1`).all(target) as { id: number }[]).map((r) => r.id);
    expect(projectsOf).toEqual([pa, pb]);
    const sourcesOf = (db.prepare(`SELECT trusted_source_id AS id FROM trusted_source_tags WHERE tag_id = ? ORDER BY 1`).all(target) as { id: number }[]).map((r) => r.id);
    expect(sourcesOf).toEqual([s1!.id, s2!.id].sort((x, y) => x - y));
    expect(count(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ?`, target)).toBe(2);

    const body = (db.prepare(`SELECT body FROM style_rules WHERE tag_id = ?`).get(target) as { body: string }).body;
    expect(body.startsWith('Hedef metin')).toBe(true);
    expect(body).toMatch(/merge-a[^\n]*\n\nA metni/);
    expect(body).toMatch(/merge-b[^\n]*\n\nB metni/);
    expect(body.indexOf('A metni')).toBeLessThan(body.indexOf('B metni'));
    expect(count(`SELECT count(*) AS n FROM style_rules WHERE tag_id IN (?, ?)`, a, b)).toBe(0);
  });

  it('merges into a new target created empty by the same request', async () => {
    const a = await newTag('into-new-a');
    const b = await newTag('into-new-b');
    const p = project();
    tagProject(p, a);
    row(b, 'Gamma', 'Gama', 'noun');
    await call('POST', '/api/style-rules', { tagId: a, body: 'Yeni A' });

    const res = await call('POST', '/api/tags/merge', { from: [a, b], newName: 'Brand New' });
    expect(res.status).toBe(200);
    const created = db.prepare(`SELECT id FROM tags WHERE name = 'brand new'`).get() as { id: number };
    expect(res.body.targetId).toBe(created.id);
    expect(count(`SELECT count(*) AS n FROM project_tags WHERE tag_id = ? AND project_id = ?`, created.id, p)).toBe(1);
    expect(count(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ?`, created.id)).toBe(1);
    const guide = (db.prepare(`SELECT body FROM style_rules WHERE tag_id = ?`).get(created.id) as { body: string }).body;
    expect(guide).toContain('Yeni A');
  });

  it('rejects a target that is also in the merge list, an empty list and an existing new name, changing nothing', async () => {
    const a = await newTag('bad-a');
    const b = await newTag('bad-b');

    const same = await call('POST', '/api/tags/merge', { from: [a, b], to: a });
    expect(same.status).toBe(400);
    expect(same.body.error).toMatch(/hedef/i);

    expect((await call('POST', '/api/tags/merge', { from: [], to: a })).status).toBe(400);

    const clash = await call('POST', '/api/tags/merge', { from: [a], newName: 'bad-b' });
    expect(clash.status).toBe(400);
    expect(clash.body.error).toMatch(/zaten var/);

    expect((await call('POST', '/api/tags/merge', { from: [a] })).status).toBe(400);
    expect(count(`SELECT count(*) AS n FROM tags WHERE id IN (?, ?)`, a, b)).toBe(2);
  });
});

describe('global style guide', () => {
  it('can be saved and read back as the rule with no tag', async () => {
    expect((await call('POST', '/api/style-rules', { tagId: null, body: 'Genel kural' })).status).toBe(200);
    const rules = (await call('GET', '/api/style-rules')).body as any[];
    expect(rules.find((r) => r.tagId === null)).toMatchObject({ body: 'Genel kural' });
  });

  it('is labelled in the panel as part of every AI request', async () => {
    const { readFileSync } = await import('node:fs');
    const view = readFileSync('panel/src/TagsAndStyle.vue', 'utf8');
    expect(view).toContain('Her AI isteğine eklenir');
    expect(view).toContain('selectRule(null)');
  });
});

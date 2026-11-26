import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { defaultTagId } from '../src/server/sources.ts';
import { matchesSourceQuery } from '../panel/src/sourceSearch.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;
const realFetch = globalThis.fetch;

/** Per-project catalogue served for its export; a project can also be held back. */
const catalogues = new Map<string, [string, string][]>();
const exportCalls = new Map<string, number>();
let gate: Promise<void> | null = null;
let holdProject: string | null = null;

const po = (pairs: [string, string][]): string =>
  `msgid ""\nmsgstr ""\n"Content-Type: text/plain; charset=UTF-8\\n"\n\n` +
  pairs.map(([id, str]) => `msgid "${id}"\nmsgstr "${str}"\n`).join('\n');

const STATS_HTML =
  '<a>All&nbsp;(4)</a> <a>Translated&nbsp;(3)</a> <a>Fuzzy&nbsp;(0)</a> <a>Waiting&nbsp;(0)</a> <a>Untranslated&nbsp;(1)</a>';

beforeAll(async () => {
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  // The server's own address is real; everything else is wordpress.org, which is stubbed.
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(base)) return realFetch(input, init);
    if (url.includes('export-translations')) {
      const path = /projects\/(.+?)\/tr\/default/.exec(url)![1]!;
      const calls = (exportCalls.get(path) ?? 0) + 1;
      exportCalls.set(path, calls);
      // The first call is the add-time check; the sync is the second.
      if (holdProject === path && calls > 1 && gate) await gate;
      const pairs = catalogues.get(path);
      if (!pairs) return new Response('not found', { status: 404 });
      return new Response(po(pairs), { headers: { 'content-type': 'application/octet-stream' } });
    }
    return new Response(STATS_HTML, { headers: { 'content-type': 'text/html' } });
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
  server.close();
  db.close();
});

const call = async (method: string, path: string, body?: unknown) => {
  const res = await realFetch(`${base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: (await res.json()) as any };
};

const urlOf = (path: string) => `https://translate.wordpress.org/projects/${path}/tr/default/`;

async function idle(): Promise<any> {
  for (let i = 0; i < 200; i += 1) {
    const state = (await call('GET', '/api/sources/sync')).body;
    if (!state.running) return state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('sync never finished');
}

async function add(path: string, pairs: [string, string][], extra: Record<string, unknown> = {}) {
  catalogues.set(path, pairs);
  return call('POST', '/api/sources', { url: urlOf(path), ...extra });
}

const sources = async (): Promise<any[]> => (await call('GET', '/api/sources')).body;
const sourceOf = async (id: number) => (await sources()).find((s) => s.id === id);
const memory = (text: string) =>
  db.prepare(`SELECT id, ignored FROM glossary_entries WHERE source_text = ? AND pos IS NULL`).all(text) as {
    id: number;
    ignored: number;
  }[];

describe('adding a trusted project', () => {
  it('starts a sync of just that project, and its entries land in Terim Bankası', async () => {
    const res = await add('wp-plugins/spec-one/stable', [
      ['Save', 'Kaydet'],
      ['Cancel', 'İptal'],
    ]);
    expect(res.status).toBe(200);
    expect(res.body.queued).toBe(false);
    expect(res.body.sync).toMatchObject({ partial: true });

    const done = await idle();
    expect(done.errors).toEqual([]);
    expect(done.results).toHaveLength(1);

    const row = await sourceOf(res.body.id);
    expect(row).toMatchObject({ entries: 2, label: 'wp-plugins/spec-one/stable', translated: 3, untranslated: 1, percent: 75 });
    expect(row.lastSyncedAt).toBeTruthy();
    // No tag given: the entries went under the default tag.
    expect(row.tagIds).toEqual([defaultTagId(db)]);
    expect(memory('Save')).toHaveLength(1);
  });

  it('keeps a given name and tags', async () => {
    const tag = (await call('POST', '/api/tags', { name: 'spec-tag' })).body.id;
    const res = await add('wp-plugins/spec-two/stable', [['Delete', 'Sil']], { label: '  Benim Eklentim ', tagIds: [tag] });
    await idle();
    expect(await sourceOf(res.body.id)).toMatchObject({ label: 'Benim Eklentim', tagIds: [tag], entries: 1 });
    expect(
      db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE source_text = 'Delete' AND tag_id = ?`).get(tag),
    ).toEqual({ n: 1 });
  });

  it('queues the sync behind a running one instead of dropping it', async () => {
    let release!: () => void;
    gate = new Promise<void>((resolve) => (release = resolve));
    holdProject = 'wp-plugins/spec-slow/stable';

    const slow = await add('wp-plugins/spec-slow/stable', [['Slow', 'Yavaş']]);
    expect(slow.body.sync.running).toBe(true);
    const waiting = await add('wp-plugins/spec-waits/stable', [['Waits', 'Bekler']]);
    expect(waiting.body.queued).toBe(true);
    expect(waiting.body.sync.queued).toContain(waiting.body.id);

    release();
    gate = null;
    holdProject = null;
    await idle();

    expect((await sourceOf(slow.body.id)).entries).toBe(1);
    expect((await sourceOf(waiting.body.id)).entries).toBe(1);
  });

  it('refuses a project that is already trusted', async () => {
    const res = await add('wp-plugins/spec-one/stable', [['Save', 'Kaydet']]);
    expect(res.status).not.toBe(200);
  });
});

describe('searching and filtering', () => {
  const source = { label: 'Benim Eklentim', projectPath: 'wp-plugins/spec-two/stable', translateUrl: urlOf('wp-plugins/spec-two/stable') };

  it('matches the display name, the project path and the URL, ignoring case', () => {
    expect(matchesSourceQuery(source, 'benim')).toBe(true);
    expect(matchesSourceQuery(source, 'SPEC-TWO')).toBe(true);
    expect(matchesSourceQuery(source, 'translate.wordpress.org/projects/wp-plugins/spec-two')).toBe(true);
    expect(matchesSourceQuery(source, 'başka')).toBe(false);
    expect(matchesSourceQuery(source, '   ')).toBe(true);
  });

  it('matches the path as the name when the source has no label', () => {
    expect(matchesSourceQuery({ ...source, label: null }, 'spec-two')).toBe(true);
  });

  it('is wired to the search box and the tag filter in the panel', () => {
    const view = readFileSync('panel/src/TrustedSources.vue', 'utf8');
    expect(view).toContain('matchesSourceQuery(s, searchQuery.value)');
    expect(view).toContain('s.tagIds.includes(filterTagId.value!)');
  });

  it('exposes tag ids so the filter can work', async () => {
    const tagged = (await sources()).filter((s) => s.label === 'Benim Eklentim');
    expect(tagged).toHaveLength(1);
    expect(tagged[0].tagIds).toHaveLength(1);
  });
});

describe('row and bulk actions', () => {
  it('assigns and removes a tag across several projects', async () => {
    const tag = (await call('POST', '/api/tags', { name: 'bulk-tag' })).body.id;
    const ids = (await sources()).slice(0, 3).map((s) => s.id);
    expect((await call('POST', '/api/sources/bulk-tags', { ids, add: [tag] })).body.changed).toBe(3);
    expect((await sources()).filter((s) => s.tagIds.includes(tag))).toHaveLength(3);
    expect((await call('POST', '/api/sources/bulk-tags', { ids, remove: [tag] })).body.changed).toBe(3);
    expect((await sources()).filter((s) => s.tagIds.includes(tag))).toHaveLength(0);
  });

  it('refreshes stats for the picked projects and reports how many', async () => {
    const ids = (await sources()).slice(0, 2).map((s) => s.id);
    const res = await call('POST', '/api/sources/stats', { ids });
    expect(res.body.updated).toBe(2);
    const after = (await sources()).filter((s) => ids.includes(s.id));
    expect(after.every((s) => s.totalStrings === 4 && s.percent === 75 && s.lastSyncedAt)).toBe(true);
  });

  it('refresh-all in the panel shows total, done and remaining with a spinner, and reloads', () => {
    const view = readFileSync('panel/src/TrustedSources.vue', 'utf8');
    expect(view).toContain('refreshProgress.total - refreshProgress.done');
    expect(view).toContain('class="inline-spinner"');
    expect(view).toMatch(/refreshStats\(\)/);
    const refresh = view.slice(view.indexOf('async function refreshStats'), view.indexOf('async function refreshSingleSource'));
    expect(refresh).toContain('await load()');
  });

  it('deletes one project, then several', async () => {
    const before = (await sources()).length;
    const [one, two, three] = (await sources()).slice(-3);
    expect((await call('DELETE', `/api/sources/${one.id}`)).status).toBe(200);
    expect((await sources()).length).toBe(before - 1);
    const bulk = await call('POST', '/api/sources/bulk-delete', { ids: [two.id, three.id] });
    expect(bulk.body.removed).toBe(2);
    expect((await sources()).length).toBe(before - 3);
  });
});

describe('removing a project sweeps only its own entries', () => {
  it('keeps shared entries, Sözlük rows and the ignored flag of survivors', async () => {
    const a = await add('wp-plugins/sweep-a/stable', [
      ['SweepShared', 'Ortak'],
      ['SweepOnlyA', 'Sadece A'],
    ]);
    await idle();
    const b = await add('wp-plugins/sweep-b/stable', [
      ['SweepShared', 'Ortak'],
      ['SweepOnlyB', 'Sadece B'],
    ]);
    await idle();

    const shared = memory('SweepShared');
    expect(shared).toHaveLength(1); // both projects vouch for one row
    db.prepare(`UPDATE glossary_entries SET ignored = 1 WHERE id = ?`).run(shared[0]!.id);

    // A Sözlük row (pos set) with the same wording as a swept entry must survive.
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin)
       VALUES ('x', 'SweepOnlyA', ?, 'Sözlükteki A', 'noun', 'owner')`,
    ).run(defaultTagId(db));

    expect((await call('DELETE', `/api/sources/${a.body.id}`)).status).toBe(200);

    expect(memory('SweepOnlyA')).toHaveLength(0);
    expect(memory('SweepShared')).toEqual([{ id: shared[0]!.id, ignored: 1 }]);
    expect(memory('SweepOnlyB')).toHaveLength(1);
    expect(
      db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE source_text = 'SweepOnlyA' AND pos = 'noun'`).get(),
    ).toEqual({ n: 1 });

    // Removing the last vouching project removes the shared entry too.
    await call('DELETE', `/api/sources/${b.body.id}`);
    expect(memory('SweepShared')).toHaveLength(0);
    expect(memory('SweepOnlyB')).toHaveLength(0);
  });
});

describe('the page locks while something long runs', () => {
  const view = readFileSync('panel/src/TrustedSources.vue', 'utf8');
  const template = view.slice(view.indexOf('<template>'));

  it('defines one busy flag covering refresh-all, import, sync and adding', () => {
    expect(view).toMatch(/const busy = computed\(\s*\(\) =>\s*refreshingStats\.value \|\|\s*importProgress\.value\.running \|\|\s*syncing\.value \|\|\s*addingSource\.value/);
  });

  it('disables search, tag filter, add, bulk buttons, row buttons and sorting on it, but not Stop', () => {
    expect(template).toMatch(/v-model="searchQuery"[^>]*:disabled="busy"/);
    expect(template).toMatch(/aria-label="Etikete göre filtrele"\s*:disabled="busy"/);
    expect(template).toMatch(/:disabled="busy" @click="openAddModal"/);
    expect(template).toContain(`@click="busy ? undefined : toggleSort('rank')"`);
    expect(template).toContain('@click="dropPicked"');
    expect(template).toContain('@click="dropSingle(source)"');
    // Nothing is gated on refresh-all alone any more: the one flag covers every long task.
    expect(template).not.toContain(':disabled="refreshingStats"');
    expect(template).toMatch(/data-testid="sync-stop" :disabled="stoppingSync"/);
  });

  it('says Terim Bankası for the sync and shows it running after an add', () => {
    expect(template).toContain("Terim Bankası\\'nı Eşitle");
    expect(view).toContain('sync.value = added.sync');
  });
});

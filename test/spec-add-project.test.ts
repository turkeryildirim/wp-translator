import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { mergeSuggestions } from '../src/project/import.ts';
import { parsePo } from '../src/po/parse.ts';

/**
 * "Proje Ekle" and "Yenile" against a real server on :memory:, with
 * translate.wordpress.org stubbed: four exports per project (everything,
 * waiting, fuzzy, untranslated).
 */

const URL = 'https://translate.wordpress.org/projects/meta/demo/tr/default/';

const po = (units: { id: string; str?: string; ctxt?: string }[]): string =>
  ['msgid ""', 'msgstr ""', '"Language: tr\\n"', '']
    .concat(
      units.flatMap((u) => [
        ...(u.ctxt ? [`msgctxt "${u.ctxt}"`] : []),
        `msgid "${u.id}"`,
        `msgstr "${u.str ?? ''}"`,
        '',
      ]),
    )
    .join('\n');

interface Exports {
  all: string;
  waiting: string;
  fuzzy: string;
  untranslated: string;
}

let exportsNow: Exports;
let failWaiting = false;
let requested: string[] = [];

const base = (): Exports => ({
  all: po([
    { id: 'Save', str: 'Kaydet' },
    { id: 'Cancel' },
    { id: 'Delete' },
    { id: 'Close' },
  ]),
  waiting: po([{ id: 'Cancel', str: 'İptal' }, { id: 'Gone', str: 'Yok' }]),
  fuzzy: po([{ id: 'Cancel', str: 'Vazgeç' }, { id: 'Delete', str: 'Sil' }]),
  untranslated: po([{ id: 'Close' }]),
});

let db: Db;
let server: ReturnType<typeof startServer>;
let origin: string;

beforeEach(async () => {
  exportsNow = base();
  failWaiting = false;
  requested = [];
  vi.stubGlobal('fetch', ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.includes('export-translations')) return realFetch(input, init);
    requested.push(url);
    if (url.includes('waiting')) {
      return Promise.resolve(
        failWaiting ? new Response('boom', { status: 500 }) : new Response(exportsNow.waiting),
      );
    }
    if (url.includes('fuzzy')) return Promise.resolve(new Response(exportsNow.fuzzy));
    if (url.includes('untranslated')) return Promise.resolve(new Response(exportsNow.untranslated));
    return Promise.resolve(new Response(exportsNow.all));
  }) as typeof fetch);

  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

const realFetch = globalThis.fetch;

afterEach(() => {
  vi.unstubAllGlobals();
  server.close();
  db.close();
});

const call = (path: string, init?: RequestInit) => realFetch(`${origin}${path}`, init);
const post = (path: string, body: unknown) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

const add = async (tagIds: number[] = []) => post('/api/projects', { url: URL, tagIds });

const unitsOf = async (projectId: number, query = '') =>
  (await (await call(`/api/projects/${projectId}/units?${query}`)).json()) as {
    rows: { msgid: string; msgstr: string | null; state: string; suggestion: string | null; upstream: string | null }[];
    total: number;
    counts: Record<string, number>;
  };

describe('adding a project takes translated, untranslated, waiting and fuzzy content', () => {
  it('fetches four exports and lands waiting and fuzzy units in review with their suggestion', async () => {
    const res = await add();
    expect(res.status).toBe(200);
    const { projectId, strings } = (await res.json()) as { projectId: number; strings: number };
    expect(strings).toBe(4);

    expect(requested).toHaveLength(4);
    expect(requested.some((url) => url.includes('waiting'))).toBe(true);
    expect(requested.some((url) => url.includes('fuzzy'))).toBe(true);
    expect(requested.some((url) => url.includes('untranslated'))).toBe(true);

    const { rows, counts } = await unitsOf(projectId);
    const byId = Object.fromEntries(rows.map((row) => [row.msgid, row]));

    // Translated upstream: settled.
    expect(byId.Save).toMatchObject({ state: 'ok', msgstr: 'Kaydet', suggestion: null, upstream: 'current' });
    // Both waiting and fuzzy exist for Cancel: waiting wins.
    expect(byId.Cancel).toMatchObject({ state: 'review', msgstr: 'İptal', suggestion: 'waiting', upstream: 'untranslated' });
    // Fuzzy only.
    expect(byId.Delete).toMatchObject({ state: 'review', msgstr: 'Sil', suggestion: 'fuzzy', upstream: 'untranslated' });
    // Nothing anywhere.
    expect(byId.Close).toMatchObject({ state: 'untranslated', msgstr: null, suggestion: null });

    // A suggestion is never `current` upstream, so nothing is recorded as what wp.org holds.
    const stored = db
      .prepare(`SELECT upstream_msgstr AS u FROM translation_units WHERE msgid IN ('Cancel', 'Delete')`)
      .all() as { u: string | null }[];
    expect(stored.every((row) => row.u === null)).toBe(true);

    // Tab counts: Bekleyen excludes the fuzzy ones.
    expect(counts).toMatchObject({ all: 4, translated: 1, untranslated: 1, waiting: 1, fuzzy: 1 });
    expect((await unitsOf(projectId, 'view=fuzzy')).rows.map((row) => row.msgid)).toEqual(['Delete']);
    expect((await unitsOf(projectId, 'view=waiting')).rows.map((row) => row.msgid)).toEqual(['Cancel']);
  });

  it('clears a stale translation from the unfiltered export when the untranslated export lists the original empty', async () => {
    exportsNow.all = po([{ id: 'Save', str: 'Kaydet' }, { id: 'Paysandú', str: 'Paysandú' }]);
    exportsNow.waiting = po([]);
    exportsNow.fuzzy = po([]);
    exportsNow.untranslated = po([{ id: 'Paysandú' }]);

    const { projectId } = (await (await add()).json()) as { projectId: number };
    const { rows } = await unitsOf(projectId);
    const byId = Object.fromEntries(rows.map((row) => [row.msgid, row]));
    expect(byId.Save).toMatchObject({ state: 'ok', msgstr: 'Kaydet', upstream: 'current' });
    expect(byId['Paysandú']).toMatchObject({ state: 'untranslated', msgstr: null, upstream: 'untranslated', suggestion: null });
    expect(
      db.prepare(`SELECT upstream_msgstr AS u FROM translation_units WHERE project_id = ? AND msgid = 'Paysandú'`).get(projectId),
    ).toEqual({ u: null });
  });

  it('counts entries of the filtered exports that match no original in a log line', async () => {
    await add();
    const row = db
      .prepare(`SELECT message FROM system_logs WHERE category = 'import'`)
      .get() as { message: string } | undefined;
    expect(row?.message).toMatch(/1 kayıt/);
  });

  it('runs the quality checks on a suggestion like on any translated unit', async () => {
    exportsNow.all = po([{ id: 'Hello %s' }]);
    exportsNow.waiting = po([{ id: 'Hello %s', str: 'Merhaba' }]);
    exportsNow.fuzzy = po([]);
    const { projectId } = (await (await add()).json()) as { projectId: number };
    const row = db.prepare(`SELECT blocked, state FROM translation_units WHERE project_id = ?`).get(projectId);
    expect(row).toEqual({ blocked: 1, state: 'review' });
  });

  it('never fills from the glossary at import; suggestions arrive as wp.org has them', async () => {
    // Glossary entries exist before the import; the import must not use them.
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
    const { sourceHash } = await import('../src/glossary/key.ts');
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
       VALUES (?, 'Cancel', ?, 'Glossary Cancel', 'owner')`,
    ).run(sourceHash('Cancel'), tag);
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
       VALUES (?, 'Close', ?, 'Kapat', 'owner')`,
    ).run(sourceHash('Close'), tag);

    const { projectId } = (await (await add([tag])).json()) as { projectId: number };
    const { rows } = await unitsOf(projectId);
    const byId = Object.fromEntries(rows.map((row) => [row.msgid, row]));
    expect(byId.Cancel).toMatchObject({ msgstr: 'İptal', suggestion: 'waiting' });
    expect(byId.Close).toMatchObject({ state: 'untranslated', msgstr: null });
    expect(
      db.prepare(`SELECT msgstr, state, provenance FROM translation_units WHERE project_id = ? AND msgid = 'Close'`).get(projectId),
    ).toMatchObject({ state: 'untranslated', provenance: null });
  });

  it('fails the whole add with a Turkish error when the waiting export fails, and stores nothing', async () => {
    failWaiting = true;
    const res = await add();
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toMatch(/Bekleyen çeviriler alınamadı/);
    expect((db.prepare(`SELECT count(*) AS n FROM projects`).get() as { n: number }).n).toBe(0);
    expect((db.prepare(`SELECT count(*) AS n FROM translation_units`).get() as { n: number }).n).toBe(0);
  });
});

describe('reloading picks up changed suggestions', () => {
  it('replaces suggestions with what wp.org has now', async () => {
    const { projectId } = (await (await add()).json()) as { projectId: number };

    // Cancel's waiting submission is approved upstream; Delete's fuzzy one is gone.
    exportsNow.all = po([
      { id: 'Save', str: 'Kaydet' },
      { id: 'Cancel', str: 'İptal' },
      { id: 'Delete' },
      { id: 'Close' },
    ]);
    exportsNow.waiting = po([]);
    exportsNow.fuzzy = po([]);

    const res = await post(`/api/projects/${projectId}/reload`, {});
    expect(res.status).toBe(200);

    const { rows, counts } = await unitsOf(projectId);
    const byId = Object.fromEntries(rows.map((row) => [row.msgid, row]));
    expect(byId.Cancel).toMatchObject({ state: 'ok', suggestion: null, upstream: 'current' });
    expect(byId.Delete).toMatchObject({ state: 'untranslated', suggestion: null });
    expect(counts).toMatchObject({ waiting: 0, fuzzy: 0 });
  });

  it('does not fill from the glossary on reload either', async () => {
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
    const { sourceHash } = await import('../src/glossary/key.ts');
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Close', 'verb', ?, 'Kapat', 'owner')`,
    ).run(sourceHash('Close'), tag);
    const { projectId } = (await (await add([tag])).json()) as { projectId: number };
    expect((await post(`/api/projects/${projectId}/reload`, {})).status).toBe(200);
    expect(
      db.prepare(`SELECT msgstr, state FROM translation_units WHERE project_id = ? AND msgid = 'Close'`).get(projectId),
    ).toEqual({ msgstr: null, state: 'untranslated' });
  });

  it('does not count an untouched suggestion as the owner’s work, but counts an approved one', async () => {
    const { projectId } = (await (await add()).json()) as { projectId: number };
    const cost = async () => ((await (await call(`/api/projects/${projectId}/reload`)).json()) as { discards: number }).discards;
    expect(await cost()).toBe(0);

    const cancel = (await unitsOf(projectId)).rows.find((row) => row.msgid === 'Cancel')!;
    const id = (db.prepare(`SELECT id FROM translation_units WHERE msgid = 'Cancel'`).get() as { id: number }).id;
    expect(cancel.suggestion).toBe('waiting');
    await post(`/api/units/${id}`, { approve: true });
    expect(await cost()).toBe(1);
  });

  it('fails a reload with a failing waiting export and leaves the project as it was', async () => {
    const { projectId } = (await (await add()).json()) as { projectId: number };
    failWaiting = true;
    const res = await post(`/api/projects/${projectId}/reload`, {});
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect((await unitsOf(projectId)).total).toBe(4);
  });
});

describe('mergeSuggestions', () => {
  it('matches on context, singular and plural, and never overwrites a translated unit', () => {
    const all = parsePo(po([{ id: 'May', ctxt: 'month' }, { id: 'May', ctxt: 'modal verb' }, { id: 'Done', str: 'Bitti' }]));
    const waiting = parsePo(po([{ id: 'May', ctxt: 'month', str: 'Mayıs' }, { id: 'Done', str: 'Tamam' }, { id: 'Nope', str: 'Yok' }]));
    const { catalogue, ignored } = mergeSuggestions(all, waiting, parsePo(po([])));
    const by = Object.fromEntries(catalogue.units.map((unit) => [`${unit.msgctxt}:${unit.msgid}`, unit]));
    expect(by['month:May']).toMatchObject({ msgstr: 'Mayıs', suggestion: 'waiting' });
    expect(by['modal verb:May']!.msgstr).toBeUndefined();
    expect(by['undefined:Done']).toMatchObject({ msgstr: 'Bitti' });
    expect(by['undefined:Done']!.suggestion).toBeUndefined();
    expect(ignored).toBe(1);
  });
});

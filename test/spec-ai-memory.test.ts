import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { remember } from '../src/ai/memory.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;

const get = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as any;
const post = async (path: string, body: unknown) =>
  (await (await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })).json()) as any;

let n = 0;
const put = (kind: 'translation' | 'judgement', sourceText: string, answer: unknown, engine: string | null = 'agy') =>
  remember(db, {
    kind,
    keyHash: `k${++n}`,
    rulesHash: 'r',
    sourceText,
    question: { source: sourceText },
    answer,
    model: 'm1',
    engine,
  });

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
beforeEach(() => {
  db.prepare('DELETE FROM ai_memory').run();
});

const sources = (res: any) => res.entries.map((e: any) => e.sourceText).sort();

describe('AI memory over HTTP', () => {
  it('lists by kind and shows the engine; old rows have a null engine', async () => {
    put('translation', 'Save', { t: 'Kaydet' }, 'codex');
    put('judgement', 'Save', { verdict: 'exact', reason: 'ok' }, 'claude');
    put('translation', 'Old', { t: 'Eski' }, null);
    expect((await get('/api/memory')).total).toBe(3);
    const tr = await get('/api/memory?kind=translation');
    expect(tr.total).toBe(2);
    const byTitle = Object.fromEntries(tr.entries.map((e: any) => [e.sourceText, e]));
    expect(byTitle.Save.engine).toBe('codex');
    expect(byTitle.Save.model).toBe('m1');
    expect(byTitle.Old.engine).toBeNull();
    expect((await get('/api/memory?kind=judgement')).entries[0].engine).toBe('claude');
  });

  it('pages with limit and offset', async () => {
    for (let i = 0; i < 5; i++) put('translation', `S${i}`, { t: 'x' });
    const page = await get('/api/memory?limit=2&offset=2');
    expect(page.total).toBe(5);
    expect(page.entries).toHaveLength(2);
  });

  it('searches by scope', async () => {
    put('translation', 'Install', { t: 'Yükle' });
    put('translation', 'Other', { t: 'install burada' });
    expect(sources(await get('/api/memory?search=install&scope=source'))).toEqual(['Install']);
    expect(sources(await get('/api/memory?search=install&scope=answer'))).toEqual(['Other']);
    expect(sources(await get('/api/memory?search=install&scope=both'))).toEqual(['Install', 'Other']);
    expect(sources(await get('/api/memory?search=install'))).toEqual(['Install', 'Other']);
  });

  it('case-sensitive search is byte-exact; insensitive folds', async () => {
    put('translation', 'Install', { t: 'x' });
    put('translation', 'install', { t: 'x' });
    expect(sources(await get('/api/memory?search=Install&scope=source&caseSensitive=1'))).toEqual(['Install']);
    expect(sources(await get('/api/memory?search=Install&scope=source'))).toEqual(['Install', 'install']);
  });

  it('Turkish answers: İnsan equals insan, insan does not equal Insan', async () => {
    put('translation', 'Human', { t: 'İnsan' });
    put('translation', 'Human lower', { t: 'insan' });
    put('translation', 'Human latin', { t: 'Insan' });
    const q = (s: string, extra = '') => get(`/api/memory?scope=answer&search=${encodeURIComponent(s)}${extra}`);
    // İnsan and insan are equal, in both directions.
    expect(sources(await q('insan'))).toEqual(['Human', 'Human lower']);
    expect(sources(await q('İnsan'))).toEqual(['Human', 'Human lower']);
    // Insan (dotless-ı pair) is a different word from insan.
    expect(sources(await q('Insan'))).toEqual(['Human latin']);
    // Sensitive: exact bytes only.
    expect(sources(await q('insan', '&caseSensitive=1'))).toEqual(['Human lower']);
    expect(sources(await q('İnsan', '&caseSensitive=1'))).toEqual(['Human']);
  });

  it('finds quotes in answers (the stored JSON is escaped)', async () => {
    put('translation', 'Quote', { t: 'Bir "alıntı"' });
    expect(sources(await get(`/api/memory?scope=answer&search=${encodeURIComponent('"alıntı"')}`))).toEqual(['Quote']);
  });

  it('deletes one row, a selection, and everything', async () => {
    for (let i = 0; i < 4; i++) put('translation', `T${i}`, { t: 'x' });
    put('judgement', 'J', { verdict: 'exact' });
    const all = await get('/api/memory');
    const ids = all.entries.map((e: any) => e.id);
    const one = (await (await fetch(`${base}/api/memory/${ids[0]}`, { method: 'DELETE' })).json()) as { deleted: boolean };
    expect(one.deleted).toBe(true);
    expect((await post('/api/memory/delete', { ids: [ids[1], ids[2]] })).deleted).toBe(2);
    expect((await get('/api/memory')).total).toBe(2);
    expect((await post('/api/memory/delete', { all: true })).deleted).toBe(2);
    expect((await get('/api/memory')).total).toBe(0);
  });

  it('delete-all honours the active kind', async () => {
    put('translation', 'T', { t: 'x' });
    put('judgement', 'J', { verdict: 'exact' });
    expect((await post('/api/memory/delete', { all: true, kind: 'judgement' })).deleted).toBe(1);
    const rest = await get('/api/memory');
    expect(rest.entries.map((e: any) => e.kind)).toEqual(['translation']);
  });
});

describe('AI Hafızası screen shape', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../panel/src/AiMemory.vue', import.meta.url), 'utf-8');
  it('has the scope dropdown, the case toggle and delete-all, all wired', () => {
    expect(src).toMatch(/v-model="searchScope"/);
    expect(src).toMatch(/Yalnızca kaynak/);
    expect(src).toMatch(/Yalnızca yanıt/);
    expect(src).toMatch(/Her ikisi/);
    expect(src).toMatch(/v-model="caseSensitive"/);
    expect(src).toMatch(/scope: searchScope\.value/);
    expect(src).toMatch(/caseSensitive: caseSensitive\.value/);
    expect(src).toMatch(/@click="handleClearAll"[\s\S]{0,200}Tümünü Sil/);
    expect(src).toMatch(/clearAllMemory\(activeFilter/);
    expect(src).toMatch(/e\.engine/);
  });
});

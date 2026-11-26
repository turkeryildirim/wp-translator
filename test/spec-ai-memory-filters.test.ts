import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { memoryWhere, remember } from '../src/ai/memory.ts';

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
/** Stores one row and returns its id; `day` backdates created_at to that UTC day. */
const put = (
  kind: 'translation' | 'judgement',
  sourceText: string,
  answer: unknown,
  opts: { engine?: string | null; model?: string | null; day?: string } = {},
): number => {
  remember(db, {
    kind,
    keyHash: `k${++n}`,
    rulesHash: 'r',
    sourceText,
    question: { source: sourceText },
    answer,
    model: opts.model === undefined ? 'm1' : opts.model,
    engine: opts.engine === undefined ? 'agy' : opts.engine,
  });
  const id = (db.prepare('SELECT max(id) AS id FROM ai_memory').get() as { id: number }).id;
  if (opts.day) db.prepare('UPDATE ai_memory SET created_at = ? WHERE id = ?').run(`${opts.day} 12:00:00`, id);
  return id;
};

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

describe('AI memory filters', () => {
  it('lists the distinct tools and models present, NULL included', async () => {
    put('translation', 'A', { t: 'a' }, { engine: 'codex', model: 'gpt' });
    put('translation', 'B', { t: 'b' }, { engine: 'agy', model: 'gpt' });
    put('translation', 'C', { t: 'c' }, { engine: null, model: null });
    const { facets } = await get('/api/memory');
    expect(facets.engines).toEqual([null, 'agy', 'codex']);
    expect(facets.models).toEqual([null, 'gpt']);
  });

  it('filters by tool and by model; __none__ selects rows without one', async () => {
    put('translation', 'A', { t: 'a' }, { engine: 'codex', model: 'gpt' });
    put('translation', 'B', { t: 'b' }, { engine: 'agy', model: 'flash' });
    put('translation', 'C', { t: 'c' }, { engine: null, model: null });
    expect(sources(await get('/api/memory?engine=codex'))).toEqual(['A']);
    expect(sources(await get('/api/memory?model=flash'))).toEqual(['B']);
    expect(sources(await get('/api/memory?engine=__none__'))).toEqual(['C']);
    expect(sources(await get('/api/memory?model=__none__'))).toEqual(['C']);
    expect(sources(await get('/api/memory?engine=codex&model=flash'))).toEqual([]);
    expect(sources(await get('/api/memory?engine=agy&model=flash'))).toEqual(['B']);
  });

  it('filters by inclusive day range on created_at, and reports created and last-used dates', async () => {
    put('translation', 'D1', { t: 'x' }, { day: '2026-03-01' });
    put('translation', 'D2', { t: 'x' }, { day: '2026-03-02' });
    put('translation', 'D3', { t: 'x' }, { day: '2026-03-03' });
    db.prepare("UPDATE ai_memory SET used_at = '2026-03-05 08:00:00' WHERE source_text = 'D1'").run();
    expect(sources(await get('/api/memory?dateFrom=2026-03-02'))).toEqual(['D2', 'D3']);
    expect(sources(await get('/api/memory?dateTo=2026-03-02'))).toEqual(['D1', 'D2']);
    expect(sources(await get('/api/memory?dateFrom=2026-03-02&dateTo=2026-03-02'))).toEqual(['D2']);
    expect((await get('/api/memory?dateFrom=nonsense')).total).toBe(3);
    const d1 = (await get('/api/memory?dateTo=2026-03-01')).entries[0];
    expect(d1.createdAt).toBe('2026-03-01 12:00:00');
    expect(d1.usedAt).toBe('2026-03-05 08:00:00');
  });

  it('filters judgements by verdict, which implies the judgement kind', async () => {
    put('translation', 'T', { t: 'agreed' });
    put('judgement', 'J1', { verdict: 'agreed', reason: 'iyi' });
    put('judgement', 'J2', { verdict: 'flagged', reason: 'kötü' });
    put('judgement', 'J3', { verdict: 'unknown', reason: 'belirsiz' });
    expect(sources(await get('/api/memory?verdict=agreed'))).toEqual(['J1']);
    expect(sources(await get('/api/memory?verdict=flagged'))).toEqual(['J2']);
    expect(sources(await get('/api/memory?verdict=unknown'))).toEqual(['J3']);
    expect(sources(await get('/api/memory?verdict=agreed&kind=translation'))).toEqual([]);
    expect((await get('/api/memory?verdict=flagged')).entries[0].answer.reason).toBe('kötü');
    expect((await fetch(`${base}/api/memory?verdict=maybe`)).status).toBe(400);
  });

  it('a row whose answer is not JSON never matches a verdict and does not break the list', async () => {
    put('judgement', 'J1', { verdict: 'agreed' });
    db.prepare("UPDATE ai_memory SET answer = 'not json'").run();
    expect((await get('/api/memory?verdict=agreed')).total).toBe(0);
    expect((await get('/api/memory')).total).toBe(1);
  });

  it('every filter combines with every other and with search, and totals and pages agree', async () => {
    put('judgement', 'Save post', { verdict: 'agreed' }, { engine: 'codex', model: 'gpt', day: '2026-04-02' });
    put('judgement', 'Save page', { verdict: 'agreed' }, { engine: 'codex', model: 'gpt', day: '2026-04-09' });
    put('judgement', 'Save user', { verdict: 'flagged' }, { engine: 'codex', model: 'gpt', day: '2026-04-02' });
    put('judgement', 'Save tag', { verdict: 'agreed' }, { engine: 'agy', model: 'gpt', day: '2026-04-02' });
    put('translation', 'Save all', { t: 'Hepsini kaydet' }, { engine: 'codex', model: 'gpt', day: '2026-04-02' });
    put('judgement', 'Delete post', { verdict: 'agreed' }, { engine: 'codex', model: 'gpt', day: '2026-04-02' });

    const q = '/api/memory?kind=judgement&verdict=agreed&engine=codex&model=gpt&dateFrom=2026-04-01&dateTo=2026-04-05';
    expect(sources(await get(q))).toEqual(['Delete post', 'Save post']);
    expect(sources(await get(`${q}&search=save&scope=source`))).toEqual(['Save post']);
    expect(sources(await get(`${q}&search=SAVE&scope=source&caseSensitive=1`))).toEqual([]);
    const paged = await get(`${q}&limit=1&offset=1`);
    expect(paged.total).toBe(2);
    expect(paged.entries).toHaveLength(1);
  });

  it('delete-all removes exactly what the same filters list, nothing else', async () => {
    put('judgement', 'Keep agy', { verdict: 'agreed' }, { engine: 'agy', day: '2026-05-02' });
    put('judgement', 'Gone', { verdict: 'agreed' }, { engine: 'codex', day: '2026-05-02' });
    put('judgement', 'Keep flagged', { verdict: 'flagged' }, { engine: 'codex', day: '2026-05-02' });
    put('judgement', 'Keep late', { verdict: 'agreed' }, { engine: 'codex', day: '2026-06-02' });
    put('translation', 'Keep translation', { t: 'x' }, { engine: 'codex', day: '2026-05-02' });
    const gone = await post('/api/memory/delete', {
      all: true,
      verdict: 'agreed',
      engine: 'codex',
      dateTo: '2026-05-31',
      search: 'gon',
      scope: 'source',
    });
    expect(gone.deleted).toBe(1);
    expect(sources(await get('/api/memory'))).toEqual(['Keep agy', 'Keep flagged', 'Keep late', 'Keep translation']);
    expect((await post('/api/memory/delete', { all: true })).deleted).toBe(4);
  });

  it('keeps the kind filter (and a verdict, which implies it) on idx_ai_memory_key', () => {
    const plan = (filter: Parameters<typeof memoryWhere>[0]) => {
      const { sql, params } = memoryWhere(filter);
      return [
        `SELECT count(*) FROM ai_memory ${sql}`,
        `WITH page AS (SELECT id FROM ai_memory ${sql} ORDER BY id DESC LIMIT ? OFFSET ?)
         SELECT m.id FROM page JOIN ai_memory m ON m.id = page.id ORDER BY m.id DESC`,
      ].map((q) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all(...params, ...(q.startsWith('WITH') ? [50, 0] : [])) as { detail: string }[])
          .map((r) => r.detail)
          .join(' | '),
      );
    };
    for (const filter of [{ kind: 'translation' as const }, { verdict: 'agreed' as const }]) {
      for (const text of plan(filter)) {
        expect(text).toContain('idx_ai_memory_key');
        expect(text).not.toMatch(/SCAN ai_memory/);
      }
    }
  });
});

describe('AI Hafızası filter controls', () => {
  const src = readFileSync(new URL('../panel/src/AiMemory.vue', import.meta.url), 'utf-8');
  it('has the tool, model, verdict and date controls, wired into the one active filter', () => {
    for (const id of ['filter-engine', 'filter-model', 'filter-verdict', 'date-from', 'date-to']) {
      expect(src).toContain(`data-test="${id}"`);
    }
    for (const model of ['filterEngine', 'filterModel', 'filterVerdict', 'dateFrom', 'dateTo']) {
      expect(src).toContain(`v-model="${model}"`);
      expect(src).toMatch(new RegExp(`${model}\\.value`));
    }
    for (const label of ['Uygun', 'Uygun değil', 'Kararsız', 'bilinmiyor', 'Başlangıç', 'Bitiş', 'Çeviri', 'Değerlendirme']) {
      expect(src).toContain(label);
    }
    expect(src).toContain('MEMORY_NONE');
    expect(src).toMatch(/fetchMemory\(\{\s*\.\.\.activeFilter\.value/);
    expect(src).toMatch(/clearAllMemory\(activeFilter\.value\)/);
    expect(src).toContain('data-test="created-at"');
    expect(src).toContain('data-test="used-at"');
  });
});

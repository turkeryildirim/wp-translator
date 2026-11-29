import type { AddressInfo } from 'node:net';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { LOG_CATEGORIES, logMessage } from '../src/db/logs.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;
const get = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as any;

const insertAt = (message: string, when: string) =>
  db.prepare(`INSERT INTO system_logs (level, category, message, created_at) VALUES ('info','system',?,?)`).run(message, when);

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

describe('system log retention', () => {
  it('purges a 91-day-old row and keeps an 89-day-old one', () => {
    insertAt('old', new Date(Date.now() - 91 * 86400_000).toISOString().replace('T', ' ').slice(0, 19));
    insertAt('recent', new Date(Date.now() - 89 * 86400_000).toISOString().replace('T', ' ').slice(0, 19));
    logMessage(db, { level: 'info', category: 'system', message: 'trigger purge' });
    const messages = (db.prepare('SELECT message FROM system_logs').all() as Array<{ message: string }>).map((r) => r.message);
    expect(messages).toContain('recent');
    expect(messages).not.toContain('old');
  });
});

describe('system log date filter over HTTP', () => {
  it('filters by inclusive from and to days', async () => {
    db.prepare('DELETE FROM system_logs').run();
    insertAt('d1', '2026-03-01 23:59:59');
    insertAt('d2', '2026-03-02 00:00:00');
    insertAt('d3', '2026-03-03 23:59:59');
    insertAt('d4', '2026-03-04 00:00:00');
    const msgs = (r: any) => r.entries.map((e: any) => e.message).sort();
    expect(msgs(await get('/api/logs?dateFrom=2026-03-02'))).toEqual(['d2', 'd3', 'd4']);
    expect(msgs(await get('/api/logs?dateTo=2026-03-03'))).toEqual(['d1', 'd2', 'd3']);
    const both = await get('/api/logs?dateFrom=2026-03-02&dateTo=2026-03-03');
    expect(msgs(both)).toEqual(['d2', 'd3']);
    expect(both.total).toBe(2);
    // Garbage is ignored rather than crashing.
    expect((await get('/api/logs?dateFrom=nonsense')).total).toBe(4);
  });
});

describe('log categories', () => {
  it('the API lists every category, and every category written in src is among them', async () => {
    const listed = ((await get('/api/logs')).categories as Array<{ id: string }>).map((c) => c.id);
    expect(listed).toEqual(LOG_CATEGORIES.map((c) => c.id));

    const written = new Set<string>();
    const walk = (dir: string): void => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith('.ts')) {
          for (const m of readFileSync(path, 'utf-8').matchAll(/category: '([a-z_]+)'/g)) written.add(m[1]!);
        }
      }
    };
    walk(new URL('../src', import.meta.url).pathname);
    // `judge` and `propose` are written through a variable (jobFailure in http.ts).
    written.add('judge');
    for (const category of written) expect(listed, `category ${category}`).toContain(category);
  });
});

describe('Sistem Günlüğü screen shape', () => {
  const src = readFileSync(new URL('../panel/src/SystemLogs.vue', import.meta.url), 'utf-8');
  it('says 90 days, has date filters wired to the API, lists categories from the server', () => {
    expect(src).toMatch(/Son 90 gün/);
    expect(src).not.toMatch(/Son 7 gün/);
    expect(src).toMatch(/v-model="dateFrom"/);
    expect(src).toMatch(/dateFrom: dateFrom\.value/);
    expect(src).toMatch(/dateTo: dateTo\.value/);
    expect(src).toMatch(/v-for="c in categories"/);
  });
});

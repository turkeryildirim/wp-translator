import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { importProject } from '../src/project/import.ts';
import { startTranslation, stopTranslation, translateProgress } from '../src/server/translate.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import type { TranslationProvider } from '../src/translate/types.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;
let projectId: number;
let otherId: number;

const catalogue = (msgids: string[]): Catalogue => ({
  headers: {},
  units: msgids.map((msgid, ordinal) => ({ ordinal, msgid }) as TranslationUnit),
});

const post = (path: string, body: string) =>
  fetch(`${base}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

beforeAll(async () => {
  db = openDb(':memory:');
  projectId = importProject(db, { family: 'plugin', projectPath: 'p', translateUrl: 't' }, catalogue(['Save']));
  otherId = importProject(db, { family: 'plugin', projectPath: 'q', translateUrl: 'u' }, catalogue(['Other']));
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

describe('request bodies', () => {
  it('answers 400 with a Turkish message for a body that is not JSON', async () => {
    const res = await post('/api/units/bulk-approve', '{not json');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/JSON/);
  });

  it('does not crash on a null body', async () => {
    for (const route of ['/api/units/bulk-approve', '/api/sources/bulk-delete']) {
      expect((await post(route, 'null')).status, route).toBe(400);
    }
    // Where ids are optional, null is an empty list rather than a crash.
    expect((await post('/api/glossary/bulk-delete', 'null')).status).toBe(200);
    // Routes where the body is optional treat null as empty.
    expect((await post('/api/settings/wporg/verify', 'null')).status).not.toBe(500);
  });

  it('rejects ids that are not an array of integers', async () => {
    for (const ids of ['"1,2"', '[1, "2"]', '[1.5]', '{"a":1}']) {
      const res = await post('/api/units/bulk-approve', `{"ids": ${ids}}`);
      expect(res.status, ids).toBe(400);
    }
  });

  it('rejects a publish filter that is not a string instead of publishing everything', async () => {
    const res = await post(`/api/projects/${projectId}/publish`, '{"filter": 5}');
    expect(res.status).toBe(400);
    expect((await json(res)).error).toMatch(/filter/);
  });
});

describe('status codes', () => {
  it('maps a missing unit to 404', async () => {
    expect((await fetch(`${base}/api/units/999999/detail`)).status).toBe(404);
    expect((await post('/api/units/999999', '{"msgstr":"x"}')).status).toBe(404);
    expect((await post('/api/units/999999/override', '{"rule":"r","reason":"x"}')).status).toBe(404);
  });

  it('maps a missing project export to 404', async () => {
    expect((await fetch(`${base}/api/projects/999999/export`)).status).toBe(404);
  });

  it('maps validation errors to 400', async () => {
    expect((await post('/api/tags', '{"name": ""}')).status).toBe(400);
    expect((await post('/api/tags/merge', '{"from": 1, "to": 1}')).status).toBe(400);
    expect((await post('/api/tags/merge', '{"from": 1, "to": 99999}')).status).toBe(404);
    expect((await post(`/api/projects/${projectId}/replace`, '{}')).status).toBe(400);
  });
});

describe('listing parameters', () => {
  it('rejects a limit or offset that is not a number', async () => {
    for (const path of [
      `/api/projects/${projectId}/units?limit=abc`,
      `/api/projects/${projectId}/units?offset=-1`,
      '/api/logs?limit=NaN',
      '/api/memory?limit=x',
      '/api/glossary?limit=x',
    ]) {
      expect((await fetch(`${base}${path}`)).status, path).toBe(400);
    }
  });

  it('caps the page size of units, logs and memory at 500', async () => {
    const rows = Array.from({ length: 700 }, (_, i) => `S${i}`);
    const big = importProject(db, { family: 'plugin', projectPath: 'big', translateUrl: 'big' }, catalogue(rows));
    const page = (await json(await fetch(`${base}/api/projects/${big}/units?limit=100000`))) as { rows: unknown[]; total: number };
    expect(page.total).toBe(700);
    expect(page.rows).toHaveLength(500);

    const insert = db.prepare(`INSERT INTO system_logs (level, category, message) VALUES ('info', 'c', ?)`);
    db.transaction(() => rows.forEach((row) => insert.run(row)))();
    const logs = (await json(await fetch(`${base}/api/logs?limit=100000`))) as { entries: unknown[] };
    expect(logs.entries).toHaveLength(500);
  });
});

describe('translation runs over HTTP', () => {
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let signal: AbortSignal | undefined;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const provider: TranslationProvider = {
      name: 'stub',
      async translate(request, abort) {
        signal = abort;
        entered();
        await gate;
        return request.items.map((item) => ({ i: item.i, t: 'x' }));
      },
    };
    return { provider, release, inside, aborted: () => signal?.aborted };
  };

  it('reports busy while a run is active, and stops only the right project', async () => {
    stopTranslation();
    const { provider, release, inside, aborted } = gated();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await inside;

    const status = await json(await fetch(`${base}/api/app-status`));
    expect(status).toMatchObject({ busy: true, translationRunning: true });

    await fetch(`${base}/api/projects/${otherId}/translate`, { method: 'DELETE' });
    expect(aborted()).toBe(false);

    await fetch(`${base}/api/projects/${projectId}/translate`, { method: 'DELETE' });
    expect(aborted()).toBe(true);

    release();
    await new Promise<void>((resolve) => {
      const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
      tick();
    });
    expect(await json(await fetch(`${base}/api/app-status`))).toMatchObject({ busy: false });
  });

  it('refuses to delete a project while its run is active', async () => {
    stopTranslation();
    const { provider, release, inside } = gated();
    startTranslation(db, otherId, { provider, lanes: 1 });
    await inside;

    const res = await fetch(`${base}/api/projects/${otherId}`, { method: 'DELETE' });
    expect(res.status).toBe(409);
    expect((await json(res)).error).toMatch(/çeviri/);

    release();
    await new Promise<void>((resolve) => {
      const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
      tick();
    });
  });
});

describe('failed jobs', () => {
  it('writes a failed propose job to system_logs once, and carries the error to the ticket', async () => {
    // No provider may be reachable here: a developer machine can have `opencode`
    // installed, so PATH is emptied for the job and the spawn fails the way an
    // unavailable CLI does. A test must never start a real AI CLI.
    const savedPath = process.env.PATH;
    process.env.PATH = '';
    onTestFinished(() => {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
    });
    const res = await post('/api/propose', JSON.stringify({ items: [{ id: 1, source: 'Unseen string' }], engine: 'opencode', model: 'none' }));
    const { job } = (await json(res)) as { job: string };

    let state: { done: boolean; error?: string } = { done: false };
    for (let i = 0; i < 200 && !state.done; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      state = (await (await fetch(`${base}/api/jobs/${job}`)).json()) as typeof state;
    }
    expect(state.done).toBe(true);
    expect(state.error).toBeTruthy();
    const logs = listSystemLogs(db, { category: 'propose' }).entries;
    expect(logs).toHaveLength(1);
  }, 15_000);
});

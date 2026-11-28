import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { parseQueueWorkerConfig, queueWorkerManager } from '../src/wporg/queueWorker.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;

const post = (path: string, body: unknown) =>
  fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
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

describe('POST /api/queue-worker/start validates its body', () => {
  it.each([
    ['a mode that is neither dry_run nor apply', { mode: 'live' }],
    ['the string "false" for autoApprove', { autoApprove: 'false' }],
    ['a number for autoReject', { autoReject: 0 }],
    ['a string for autoUpdate', { autoUpdate: 'true' }],
    ['autoUpdate together with autoReject', { autoUpdate: true, autoReject: true }],
    ['an unknown engine', { engine: 'gpt' }],
    ['a negative pause', { pauseMs: -1 }],
    ['a non-numeric pause', { pauseMs: '400' }],
    ['an unknown family', { family: 'core' }],
    ['a non-string model', { model: 5 }],
  ])('answers 400 for %s and starts nothing', async (_name, body) => {
    const res = await post('/api/queue-worker/start', body);

    expect(res.status).toBe(400);
    expect(queueWorkerManager.getState().running).toBe(false);
  });

  it('accepts a well-formed body', () => {
    expect(
      parseQueueWorkerConfig({
        mode: 'apply', autoApprove: false, autoReject: true, engine: 'claude', family: 'theme', pauseMs: 0, model: 'm',
      }),
    ).toEqual({
      mode: 'apply', autoApprove: false, autoReject: true, engine: 'claude', family: 'theme', pauseMs: 0, model: 'm',
    });
    expect(parseQueueWorkerConfig({})).toEqual({});
  });

  it('never turns the string "false" into a boolean', () => {
    expect(() => parseQueueWorkerConfig({ autoApprove: 'false' })).toThrow(/autoApprove/);
  });
});

describe('POST /api/sources/sync/stop', () => {
  it('reports that nothing was running', async () => {
    const res = await post('/api/sources/sync/stop', {});
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ stopped: false, progress: { running: false } });
  });
});

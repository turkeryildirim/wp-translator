import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { startSync, stopSync, syncProgress } from '../src/server/sources.ts';

afterEach(() => vi.unstubAllGlobals());

const until = async (done: () => boolean): Promise<void> => {
  for (let i = 0; i < 400 && !done(); i += 1) await new Promise((r) => setTimeout(r, 5));
  expect(done()).toBe(true);
};

const withSource = () => {
  const db = openDb(':memory:');
  const id = Number(
    db
      .prepare(
        `INSERT INTO trusted_sources (translate_url, family, project_path, label, rank)
         VALUES ('https://translate.wordpress.org/projects/wp-plugins/p/', 'plugin', 'wp-plugins/p/dev', 'p', 1)`,
      )
      .run().lastInsertRowid,
  );
  return { db, id };
};

describe('sync failures', () => {
  it('are written to system_logs, not only kept in memory', async () => {
    const { db, id } = withSource();
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('boom', { status: 500, statusText: 'Server Error' })));

    startSync(db, [id]);
    await until(() => !syncProgress().running);

    expect(syncProgress().errors).toHaveLength(1);
    const logged = listSystemLogs(db, { level: 'error', category: 'sync' });
    expect(logged.total).toBe(1);
    expect(logged.entries[0]!.message).toContain('wp-plugins/p/dev');
    expect(logged.entries[0]!.message).toContain('500');
  });

  it('records an empty catalogue as an error and leaves the glossary alone', async () => {
    const { db, id } = withSource();
    vi.stubGlobal('fetch', () => Promise.resolve(new Response('', { status: 200 })));

    startSync(db, [id]);
    await until(() => !syncProgress().running);

    expect(listSystemLogs(db, { level: 'error', category: 'sync' }).entries[0]!.message).toMatch(/boş/);
    expect((db.prepare(`SELECT count(*) AS n FROM sync_runs`).get() as { n: number }).n).toBe(0);
  });
});

describe('stopSync', () => {
  it('aborts the request in flight, ends the run, and is not logged as a failure', async () => {
    const { db, id } = withSource();
    let started = false;
    vi.stubGlobal(
      'fetch',
      (_url: string, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          started = true;
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

    startSync(db, [id]);
    await until(() => started);
    expect(stopSync()).toBe(true);
    await until(() => !syncProgress().running);

    expect(syncProgress().errors).toHaveLength(0);
    expect(listSystemLogs(db, { category: 'sync' }).total).toBe(0);
    expect(stopSync()).toBe(false);
  });
});

describe('the queue screen', () => {
  const source = readFileSync(new URL('../panel/src/QueueReview.vue', import.meta.url), 'utf-8');

  it('shows the actions table with a basis badge and a copy button, and keeps the live-mode confirm and the log list', () => {
    expect(source).toContain('data-testid="actions-table"');
    expect(source).toContain('data-testid="basis-badge"');
    expect(source).toContain('data-testid="copy-proposal"');
    expect(source).toContain('data-testid="action-filter"');
    expect(source).toContain('confirm(');
    expect(source).toContain('Canlı İşlem Akışı');
    expect(source).toContain('data-testid="judging"');
  });

  it('never writes a proposal anywhere: the only calls are reads and the existing worker controls', () => {
    expect(source).not.toMatch(/setTranslationStatus|\/api\/judge|publishToWporg/);
  });
});

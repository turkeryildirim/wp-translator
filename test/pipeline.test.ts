import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { latestVersion } from '../src/db/migrations.ts';
import {
  PROJECT_STATUSES,
  addProjects,
  clampPercent,
  ensureSub,
  finishProject,
  markRowSending,
  markUploadSending,
  readPipeline,
  replaceRun,
  resetInterruptedRun,
  setProject,
  startProject,
  storedProjects,
  subStatuses,
  unknownRows,
  type NewProject,
  type SubStatus,
} from '../src/db/pipeline.ts';
import { startServer } from '../src/server/http.ts';

const project = (slug: string): NewProject => ({
  projectPath: `wp-plugins/${slug}`,
  family: 'plugin',
  slug,
  name: slug,
  url: `https://translate.wordpress.org/locale/tr/default/wp-plugins/${slug}/`,
});

const seed = (db: Db, slugs: string[], kind: 'completion' | 'queue' = 'completion') => {
  replaceRun(db, { id: `run-${kind}`, kind, config: { engine: 'claude' }, projects: slugs.map(project) });
  return storedProjects(db, `run-${kind}`);
};

const SUBS: SubStatus[] = ['queued', 'imported', 'translating', 'ready', 'sending', 'sent', 'failed', 'skipped', 'unverified'];

describe('migration 28', () => {
  it('adds the pipeline tables to an existing database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wpt-mig28-'));
    try {
      const path = join(dir, 'db.sqlite');
      const first = openDb(path);
      first.exec('DROP TABLE pipeline_unknown; DROP TABLE pipeline_subprojects; DROP TABLE pipeline_projects; DROP TABLE pipeline_runs');
      first.pragma('user_version = 27');
      first.close();
      const db = openDb(path);
      expect(db.pragma('user_version', { simple: true })).toBe(latestVersion);
      expect(seed(db, ['a'])).toHaveLength(1);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses unknown states and cascades a replaced run', () => {
    const db = openDb(':memory:');
    const [a] = seed(db, ['a']);
    ensureSub(db, { projectId: a!.id, path: 'wp-plugins/a/dev' });
    expect(() => db.prepare(`UPDATE pipeline_projects SET status = 'x'`).run()).toThrow(/CHECK/);
    expect(() => db.prepare(`UPDATE pipeline_subprojects SET status = 'x'`).run()).toThrow(/CHECK/);
    markRowSending(db, 'run-completion', { projectId: a!.id, path: 'wp-plugins/a/dev' }, 1);
    replaceRun(db, { id: 'next', kind: 'completion', config: {} });
    for (const table of ['pipeline_projects', 'pipeline_subprojects', 'pipeline_unknown']) {
      expect(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
    }
  });
});

describe('the start-up reset', () => {
  it.each(SUBS)('settles a working project whose sub-project was left %s', (status) => {
    const db = openDb(':memory:');
    const [a] = seed(db, ['a']);
    startProject(db, a!.id);
    ensureSub(db, { projectId: a!.id, path: 'wp-plugins/a/dev' }, status);

    expect(resetInterruptedRun(db, 'completion')).toBe(true);

    const expected: SubStatus =
      status === 'sending' ? 'unverified' : ['imported', 'translating', 'ready'].includes(status) ? 'queued' : status;
    expect(subStatuses(db, a!.id).map((s) => s.status)).toEqual([expected]);
    const view = readPipeline(db, 'completion', { limit: 10, offset: 0 });
    // Nothing is left to do when the only sub-project cannot be sent again.
    const unverified = expected === 'unverified';
    expect(view.run).toMatchObject({ status: 'stopped', resumable: !unverified });
    expect(view.run!.error).toContain('Uygulama kapandığı');
    expect(view.projects[0]!.status).toBe(unverified ? 'unverified' : 'queued');
    // Only a run still marked running is touched.
    expect(resetInterruptedRun(db, 'completion')).toBe(false);
  });

  it.each([
    ['completion', 'queued'],
    ['completion', 'failed'],
    ['queue', 'sending'],
  ] as const)('keeps a %s project resumable when a sub-project is %s', (kind, other) => {
    const db = openDb(':memory:');
    const [a] = seed(db, ['a'], kind);
    startProject(db, a!.id);
    ensureSub(db, { projectId: a!.id, path: 'wp-plugins/a/dev' }, 'unverified');
    ensureSub(db, { projectId: a!.id, path: 'wp-plugins/a/dev-readme' }, other);

    resetInterruptedRun(db, kind);

    const view = readPipeline(db, kind, { limit: 10, offset: 0 });
    expect(view.run!.resumable).toBe(true);
    expect(view.projects[0]!.status).toBe('queued');
  });

  it('runs when the server starts, for both kinds', async () => {
    const db = openDb(':memory:');
    const [a] = seed(db, ['a'], 'queue');
    startProject(db, a!.id);
    markRowSending(db, 'run-queue', { projectId: a!.id, path: 'wp-plugins/a/dev', queueStatus: 'waiting' }, 9);
    seed(db, ['b']);
    const server = startServer({ db, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const at = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      for (const kind of ['queue', 'completion']) {
        const body = (await (await fetch(`${at}/api/pipeline/${kind}`)).json()) as { run: { status: string } };
        expect(body.run.status).toBe('stopped');
      }
      expect(subStatuses(db, a!.id)[0]!.status).toBe('unverified');
      expect(unknownRows(db, 'run-queue')).toEqual([9]);
    } finally {
      server.close();
      db.close();
    }
  });
});

describe('project status after a card', () => {
  const settle = (subs: SubStatus[], outcome: Parameters<typeof finishProject>[2]) => {
    const db = openDb(':memory:');
    const [a] = seed(db, ['a']);
    subs.forEach((status, i) => ensureSub(db, { projectId: a!.id, path: `p${i}` }, status));
    return finishProject(db, a!.id, outcome, null);
  };

  it.each([
    [['sent', 'sent'], 'completed', 'done'],
    [['sent', 'failed'], 'completed', 'failed'],
    [['unverified', 'sent'], 'completed', 'unverified'],
    [['unverified', 'queued'], 'failed', 'failed'],
    [['unverified'], 'failed', 'unverified'],
    [['sending'], 'stopped', 'unverified'],
    [['sent', 'translating'], 'stopped', 'queued'],
    [['translating'], 'halt', 'failed'],
    [['queued'], 'skipped', 'skipped'],
  ] as const)('%j after %s is %s', (subs, outcome, expected) => {
    expect(settle([...subs], outcome)).toBe(expected);
  });
});

describe('writing and listing', () => {
  it('throws when the upload cannot be recorded', () => {
    const db = openDb(':memory:');
    expect(() => markUploadSending(db, { projectId: 99, path: 'x' })).toThrow('hiçbir şey gönderilmedi');
  });

  it('keeps percentages within 0 and 100', () => {
    expect(clampPercent(5, 0)).toBeNull();
    expect(clampPercent(12, 10)).toBe(100);
    expect(clampPercent(-1, 10)).toBe(0);
  });

  it('pages in the order working, unverified, failed, queued, done, skipped', () => {
    const db = openDb(':memory:');
    const rows = seed(db, ['a', 'b', 'c', 'd', 'e', 'f']);
    const statuses = ['skipped', 'done', 'queued', 'failed', 'unverified', 'working'] as const;
    rows.forEach((row, i) => setProject(db, row.id, statuses[i]!, null));
    const all = readPipeline(db, 'completion', { limit: 50, offset: 0 });
    expect(all.projects.map((p) => p.status)).toEqual([...PROJECT_STATUSES]);
    expect(all.run!.counts).toEqual(Object.fromEntries(PROJECT_STATUSES.map((s) => [s, 1])));
    expect(all.run!.resumableCount).toBe(3);
    const page = readPipeline(db, 'completion', { limit: 2, offset: 2 });
    expect(page.total).toBe(6);
    expect(page.projects.map((p) => p.slug)).toEqual(['d', 'c']);
  });

  it('holds a large run within the page', () => {
    const db = openDb(':memory:');
    replaceRun(db, { id: 'big', kind: 'queue', config: {} });
    addProjects(db, 'big', Array.from({ length: 5000 }, (_, i) => project(`p${i}`)));
    const view = readPipeline(db, 'queue', { limit: 500, offset: 0 });
    expect(view.total).toBe(5000);
    expect(view.projects).toHaveLength(500);
  });
});

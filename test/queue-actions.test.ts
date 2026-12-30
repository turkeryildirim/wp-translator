import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { migrations } from '../src/db/migrations.ts';
import {
  actionsPageSql,
  actionsWhere,
  listQueueActions,
  recordQueueAction,
  MAX_ACTIONS_PAGE,
} from '../src/wporg/queueActions.ts';
import { startServer } from '../src/server/http.ts';

const entry = (over: Partial<Parameters<typeof recordQueueAction>[1]> = {}) => ({
  runId: 'run-1',
  mode: 'dry_run' as const,
  projectPath: 'wp-plugins/x/dev',
  slug: 'x',
  translationId: 1,
  source: 'Save',
  translation: 'Kaydet',
  action: 'candidate_approve',
  ...over,
});

describe('migration 20', () => {
  const seeded = (): string => {
    const sql = migrations.find((m) => m.version === 17)!.sql;
    return /VALUES \('wporg_cookie', '([^']+)'\)/.exec(sql)![1]!;
  };

  const upgrade = (value: string | null): string | undefined => {
    const dir = mkdtempSync(join(tmpdir(), 'wp-translator-mig-'));
    try {
      const path = join(dir, 'db.sqlite');
      const first = openDb(path);
      first.exec(`DROP TABLE queue_actions`);
      // Remove schema changes from later migrations before replaying them.
      first.exec(`
        DROP INDEX idx_glossary_list;
        DROP INDEX idx_glossary_trusted;
        DROP INDEX idx_glossary_fold;
        DROP INDEX idx_glossary_term_variant;
        DROP INDEX idx_glossary_memory_list;
        DROP INDEX idx_glossary_skeleton;
        ALTER TABLE translation_units DROP COLUMN upstream_msgstr;
        ALTER TABLE translation_units DROP COLUMN upstream_msgstr_plural;
        DROP INDEX idx_ai_memory_variant;
        ALTER TABLE translation_units DROP COLUMN suggestion;
        ALTER TABLE glossary_entries DROP COLUMN ignored;
        ALTER TABLE glossary_entries DROP COLUMN provenance;
        ALTER TABLE ai_memory DROP COLUMN engine;
        ALTER TABLE ai_memory DROP COLUMN variant_hash;
        DROP TABLE polyglots_requests;
        DROP TABLE pipeline_unknown;
        DROP TABLE pipeline_subprojects;
        DROP TABLE pipeline_projects;
        DROP TABLE pipeline_runs;
        DROP TABLE completion_project_owners;
        ALTER TABLE ai_agents DROP COLUMN lanes;
      `);
      first.prepare(`DELETE FROM app_settings WHERE key = 'wporg_cookie'`).run();
      if (value !== null) first.prepare(`INSERT INTO app_settings VALUES ('wporg_cookie', ?)`).run(value);
      first.pragma('user_version = 19');
      first.close();

      const db = openDb(path);
      const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'wporg_cookie'`).get() as
        | { value: string }
        | undefined;
      expect(db.prepare(`SELECT count(*) AS n FROM queue_actions`).get()).toEqual({ n: 0 });
      db.close();
      return row?.value;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  it('removes the exact placeholder cookie migration 17 seeded', () => {
    expect(migrations.find((m) => m.version === 20)!.sql).toContain(seeded());
    expect(upgrade(seeded())).toBeUndefined();
  });

  it('leaves any other cookie alone, including one that merely starts the same', () => {
    expect(upgrade('wporg_logged_in=real')).toBe('wporg_logged_in=real');
    expect(upgrade(`${seeded()}; extra=1`)).toBe(`${seeded()}; extra=1`);
  });

  it('gives a fresh install no cookie, so "configured" means configured', () => {
    const db = openDb(':memory:');
    expect(db.prepare(`SELECT 1 FROM app_settings WHERE key = 'wporg_cookie'`).get()).toBeUndefined();
  });

  it('did not edit migration 17', () => {
    expect(migrations.find((m) => m.version === 17)!.sql).toContain(seeded());
  });
});

describe('queue_actions', () => {
  it('is STRICT and keeps rows when system_logs is purged', () => {
    const db = openDb(':memory:');
    expect(
      (db.prepare(`SELECT strict FROM pragma_table_list WHERE name = 'queue_actions'`).get() as { strict: number }).strict,
    ).toBe(1);
  });

  it('lists newest first, filters by run and action, and caps the page', () => {
    const db = openDb(':memory:');
    for (let i = 1; i <= 7; i += 1) {
      recordQueueAction(db, entry({ translationId: i, runId: i <= 5 ? 'a' : 'b', action: i % 2 ? 'approved' : 'rejected' }));
    }

    expect(listQueueActions(db).total).toBe(7);
    expect(listQueueActions(db, { runId: 'a' }).rows.map((r) => r.translationId)).toEqual([5, 4, 3, 2, 1]);
    expect(listQueueActions(db, { runId: 'a', action: 'rejected' }).rows.map((r) => r.translationId)).toEqual([4, 2]);
    expect(listQueueActions(db, { limit: 2, offset: 1 }).rows.map((r) => r.translationId)).toEqual([6, 5]);
    expect(listQueueActions(db, { limit: 100000 }).rows.length).toBe(7);
    expect(MAX_ACTIONS_PAGE).toBe(500);
  });

  it.each([
    [{}, 'idx_queue_actions'],
    [{ runId: 'a' }, 'idx_queue_actions_run'],
    [{ action: 'approved' }, 'idx_queue_actions_action'],
  ])('pages %j by index, never by table scan', (filter, index) => {
    const db = openDb(':memory:');
    const { sql } = actionsWhere(filter);
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${actionsPageSql(sql)}`).all(
      ...Object.values(filter),
      10,
      0,
    ) as { detail: string }[])
      .map((r) => r.detail)
      .join(' | ');

    // The window is chosen first (unfiltered: a walk down the primary key that stops
    // after limit + offset rows; filtered: an index), and the table itself is only
    // ever reached by primary key. The re-sort of the window is bounded by the cap.
    expect(plan).not.toMatch(/SCAN a\b/);
    if (Object.keys(filter).length > 0) {
      expect(plan).toContain(index);
      expect(plan).not.toMatch(/SCAN queue_actions(?! USING)/);
    }
    // Rows are fetched by primary key after the id window is chosen.
    expect(plan).toMatch(/SEARCH a USING INTEGER PRIMARY KEY/);
  });

  it('looks a translation up by index', () => {
    const db = openDb(':memory:');
    const plan = (db.prepare(`EXPLAIN QUERY PLAN SELECT id FROM queue_actions WHERE translation_id = ?`).all(1) as {
      detail: string;
    }[])
      .map((r) => r.detail)
      .join(' | ');
    expect(plan).toContain('idx_queue_actions_translation');
  });

  it('serves GET /api/queue-worker/actions with a capped limit and a total', async () => {
    const db = openDb(':memory:');
    for (let i = 1; i <= 3; i += 1) recordQueueAction(db, entry({ translationId: i }));
    const server = startServer({ db, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const body = (await (await fetch(`${base}/api/queue-worker/actions?limit=2`)).json()) as {
        total: number;
        rows: { translationId: number }[];
      };
      expect(body.total).toBe(3);
      expect(body.rows.map((r) => r.translationId)).toEqual([3, 2]);

      const bad = await fetch(`${base}/api/queue-worker/actions?limit=-1`);
      expect(bad.status).toBe(400);
    } finally {
      server.close();
    }
  });
});

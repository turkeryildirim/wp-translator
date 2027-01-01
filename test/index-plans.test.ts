import { mayBeRemembered } from '../src/ai/translationMemory.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { latestVersion } from '../src/db/migrations.ts';
import { searchGlossary } from '../src/server/glossary.ts';
import { glossarySuggestionsSql, findGlossarySuggestions } from '../src/server/review.ts';
import { LINK_COUNTS_SQL, listSources, removeSources } from '../src/server/sources.ts';
import { prepare } from '../src/glossary/sync.ts';
import { searchMultiProjectUnits } from '../src/server/multiReplace.ts';
import { applyGlossary } from '../src/glossary/match.ts';
import { sourceSkeletonHash } from '../src/glossary/key.ts';
import { recallAnyRules } from '../src/ai/memory.ts';
import { judgeWordings, glossaryVariantEntries, glossarySkeletonEntries } from '../src/judge/verdict.ts';
import { LIST_POLYGLOTS_SQL, OPEN_POLYGLOTS_SQL } from '../src/wporg/polyglots.ts';
import {
  PIPELINE_COUNTS_SQL,
  PIPELINE_PAGE_SQL,
  PIPELINE_STATUS_PAGE_SQL,
  getRun,
  pipelineSubsSql,
  storedProjects,
  subStatuses,
  unknownRows,
} from '../src/db/pipeline.ts';
import { finalTranslationIds } from '../src/wporg/queueActions.ts';

/** EXPLAIN needs every placeholder bound; the values are irrelevant to the plan. */
const planOf = (db: Db, sql: string): string[] => {
  const named = [...sql.matchAll(/@(\w+)/g)].map((m) => m[1]!);
  const bound = named.length
    ? [Object.fromEntries(named.map((n) => [n, '']))]
    : Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => 1);
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...bound) as { detail: string }[]).map(
    (row) => row.detail,
  );
};

/** Records every statement a function prepares, so the plan is read for the SQL really run. */
function spyOn(db: Db): { spied: Db; sql: string[] } {
  const sql: string[] = [];
  const spied = new Proxy(db, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (key === 'prepare') {
        return (text: string) => {
          sql.push(text);
          return target.prepare(text);
        };
      }
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as Db;
  return { spied, sql };
}

describe('glossary listing (migration 21)', () => {
  const db = openDb(':memory:');

  it.each([
    ['default', {}],
    ['memory', { kind: 'memory' as const }],
    ['terms', { kind: 'term' as const }],
  ])('walks an index in ORDER BY order for the %s page, with no sort', (_name, query) => {
    const { spied, sql } = spyOn(db);
    searchGlossary(spied, query);
    const page = sql.find((text) => text.includes('WITH page'))!;
    const plan = planOf(db, page).join(' | ');

    expect(plan).toMatch(/idx_glossary_(memory_)?list/);
    // The CTE that picks the page must not sort; the outer join only reorders <=limit rows.
    const cte = planOf(db, page.slice(page.indexOf('SELECT g.id'), page.indexOf('LIMIT ? OFFSET ?') + 16));
    expect(cte.join(' | ')).not.toMatch(/TEMP B-TREE/);
  });

  it('orders totally: every ORDER BY of the page query ends in g.id, and paging never repeats a row', () => {
    const { spied, sql } = spyOn(db);
    searchGlossary(spied, {});
    searchGlossary(spied, { kind: 'term', search: 'x' });
    const pages = sql.filter((text) => text.includes('WITH page'));
    expect(pages.length).toBe(2);
    for (const text of pages) {
      const orders = [...text.matchAll(/ORDER BY ([^\n`]+)/g)].map((m) => m[1]!.trim());
      expect(orders.length).toBe(2);
      for (const order of orders) expect(order).toBe('g.source_text, g.tag_id, g.pos, g.id');
    }

    const tag = (db.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
    const insert = db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
       VALUES (?, 'Same', ?, ?, ?, 'owner')`,
    );
    for (let i = 0; i < 5; i += 1) insert.run(`h${i}`, `ctx${i}`, tag, `T${i}`);
    const seen = [0, 1, 2, 3, 4].flatMap((offset) =>
      searchGlossary(db, { limit: 1, offset }).rows.map((row) => row.id),
    );
    expect(new Set(seen).size).toBe(5);
    expect(seen).toEqual([...seen].sort((a, b) => a - b));
  });

  it('counts through an index only', () => {
    const { spied, sql } = spyOn(db);
    searchGlossary(spied, {});
    searchGlossary(spied, { kind: 'term' });
    const counts = sql.filter((text) => /count\(\*\) AS n FROM glossary_entries g/.test(text));
    expect(counts.length).toBe(2);
    for (const text of counts) {
      const plan = planOf(db, text);
      expect(plan.every((line) => /INDEX/.test(line))).toBe(true);
    }
  });
});

describe('trusted-entry sweeps (migration 21)', () => {
  it('read only the trusted rows through idx_glossary_trusted', () => {
    const db = openDb(':memory:');
    const sweep = planOf(db, prepare(db).sweepEntries.source).join(' | ');
    expect(sweep).toContain('idx_glossary_trusted');
    expect(sweep).not.toMatch(/SCAN glossary_entries(?! USING)/);

    const { spied, sql } = spyOn(db);
    removeSources(spied, []);
    const removal = sql.find((text) => text.includes("origin = 'trusted'"))!;
    expect(planOf(db, removal).join(' | ')).toContain('idx_glossary_trusted');
  });
});

describe('applyGlossary lookups (Sözlük first, then Terim Bankası)', () => {
  const db = openDb(':memory:');
  const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
  const project = Number(
    db.prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin','p','u')`).run()
      .lastInsertRowid,
  );
  db.prepare(`INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)`).run(project, tag);
  db.prepare(
    `INSERT INTO translation_units (project_id, ordinal, msgid, source_hash, state)
     VALUES (?, 0, 'Search', 'x', 'untranslated')`,
  ).run(project);

  it('reads Sözlük rows by the term key indexes and Terim Bankası rows by idx_glossary_source / the variant index, never by scan', () => {
    const { spied, sql } = spyOn(db);
    applyGlossary(spied, project);
    const lookups = sql.filter((text) => text.includes('FROM glossary_entries'));
    expect(lookups.length).toBeGreaterThanOrEqual(4);

    const exact = lookups.find((text) => text.includes('WHERE source_text = ? AND pos IS NOT NULL'))!;
    const variant = lookups.find((text) => text.includes('source_variant_hash(source_text, NULL) = ?'))!;
    expect(planOf(db, exact).join(' | ')).toMatch(/SEARCH glossary_entries USING INDEX idx_glossary_(term_key|list|search)/);
    expect(planOf(db, variant).join(' | ')).toContain('idx_glossary_term_variant');
    const skeleton = lookups.find((text) => text.includes('source_skeleton_hash(source_text, source_plural) = ?'))!;
    expect(planOf(db, skeleton).join(' | ')).toContain('idx_glossary_skeleton');
    const termSkeleton = lookups.find((text) => text.includes('source_skeleton_hash(e.source_text, e.source_plural) = ?'))!;
    expect(planOf(db, termSkeleton).join(' | ')).toContain('idx_glossary_skeleton');

    for (const text of lookups) {
      const plan = planOf(db, text.replace('LOOKUP', 'e.source_hash')).join(' | ');
      expect(plan, text).not.toMatch(/SCAN (glossary_entries|e)\b(?! USING)/);
    }
  });
});

describe('listSources (migration 21)', () => {
  it('counts links in one grouped pass over a covering index, without DISTINCT', () => {
    const db = openDb(':memory:');
    const plan = planOf(db, LINK_COUNTS_SQL).join(' | ');
    expect(plan).toContain('COVERING INDEX idx_ges_sweep');
    expect(plan).not.toContain('TEMP B-TREE');
  });

  it('still reports each source its own entry count', () => {
    const db = openDb(':memory:');
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
    const mk = (path: string) =>
      Number(
        db
          .prepare(
            `INSERT INTO trusted_sources (translate_url, project_path, family, rank) VALUES (?, ?, 'plugin', 1)`,
          )
          .run(`https://translate.wordpress.org/projects/${path}/tr/default/`, path).lastInsertRowid,
      );
    const a = mk('wp-plugins/a');
    const b = mk('wp-plugins/b');
    mk('wp-plugins/c');
    for (let i = 0; i < 3; i += 1) {
      const id = Number(
        db
          .prepare(
            `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
             VALUES (?, ?, ?, 'x', 'trusted')`,
          )
          .run(`h${i}`, `s${i}`, tag).lastInsertRowid,
      );
      db.prepare(`INSERT INTO glossary_entry_sources VALUES (?, ?, 'x', 1)`).run(id, a);
      if (i === 0) db.prepare(`INSERT INTO glossary_entry_sources VALUES (?, ?, 'x', 1)`).run(id, b);
    }
    const counts = Object.fromEntries(
      listSources(db)
        .filter((s) => ['wp-plugins/a', 'wp-plugins/b', 'wp-plugins/c'].includes(s.projectPath))
        .map((s) => [s.projectPath, s.entries]),
    );
    expect(counts).toEqual({ 'wp-plugins/a': 3, 'wp-plugins/b': 1, 'wp-plugins/c': 0 });
  });
});

describe('terminology lookup for the inspector (migration 21)', () => {
  const db = openDb(':memory:');

  it('hits the fold expression index when folding, and the source index when exact', () => {
    const both = planOf(db, glossarySuggestionsSql(true, true)).join(' | ');
    const one = planOf(db, glossarySuggestionsSql(true, false)).join(' | ');
    const exact = planOf(db, glossarySuggestionsSql(false, false)).join(' | ');

    for (const plan of [both, one]) {
      expect(plan).toContain('SEARCH g USING INDEX idx_glossary_fold');
      expect(plan).not.toMatch(/SCAN g/);
    }
    expect(exact).toMatch(/SEARCH g USING (COVERING )?INDEX idx_glossary_(search|list) \(source_text=\?\)/);
    expect(exact).not.toMatch(/SCAN g/);
  });

  it('still finds a term regardless of case and edge punctuation', () => {
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('wp')`).run().lastInsertRowid);
    const project = Number(
      db
        .prepare(
          `INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin','wp-plugins/x','u')`,
        )
        .run().lastInsertRowid,
    );
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos, is_official)
       VALUES ('h', 'Dashboard', ?, 'Pano', 'owner', 'noun', 1)`,
    ).run(tag);

    expect(findGlossarySuggestions(db, project, 'dashboard').map((r) => r.translation)).toEqual(['Pano']);
    expect(findGlossarySuggestions(db, project, 'DASHBOARD:').map((r) => r.translation)).toEqual(['Pano:']);
    expect(findGlossarySuggestions(db, project, 'Other')).toEqual([]);
  });
});

describe('multi-project replace search (migration 21 era)', () => {
  it('is restricted by project through an index when projects are selected', () => {
    const db = openDb(':memory:');
    const { spied, sql } = spyOn(db);
    searchMultiProjectUnits(spied, { findText: 'x', projectIds: [1] });
    const candidates = sql.find((text) => text.includes('json_each'))!;
    const plan = planOf(db, candidates).join(' | ');

    expect(plan).toMatch(/SEARCH u USING INDEX idx_unit_\w+ \(project_id=\?\)/);
    expect(plan).not.toMatch(/SCAN u\b/);
  });
});

describe('upgrading an existing version-20 database to migration 21', () => {
  it('indexes rows that already exist and adds the upstream columns as NULL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wp-translator-mig21-'));
    try {
      const path = join(dir, 'db.sqlite');
      const first = openDb(path);
      first.exec(`
        DROP INDEX idx_glossary_list;
        DROP INDEX idx_glossary_trusted;
        DROP INDEX idx_glossary_fold;
        DROP INDEX idx_glossary_term_variant;
        DROP INDEX idx_glossary_memory_list;
        DROP INDEX idx_glossary_skeleton;
        ALTER TABLE translation_units DROP COLUMN upstream_msgstr;
        ALTER TABLE translation_units DROP COLUMN upstream_msgstr_plural;
        -- Remove schema changes from later migrations before replaying them.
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
      const tag = (first.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
      first
        .prepare(
          `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos)
           VALUES ('h', 'Dashboard', ?, 'Pano', 'owner', 'noun')`,
        )
        .run(tag);
      first.pragma('user_version = 20');
      first.close();

      const db = openDb(path);
      expect(db.pragma('user_version', { simple: true })).toBe(latestVersion);
      const hit = db
        .prepare(`SELECT id FROM glossary_entries WHERE pos IS NOT NULL AND fold(source_text) = fold('DASHBOARD')`)
        .all();
      expect(hit).toHaveLength(1);
      const columns = (db.pragma('table_info(translation_units)') as { name: string }[]).map((c) => c.name);
      expect(columns).toEqual(expect.arrayContaining(['upstream_msgstr', 'upstream_msgstr_plural']));
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('AI memory lookup by question under any rules hash', () => {
  it('is a search on the (kind, key_hash) prefix of idx_ai_memory_key, never a scan', () => {
    const db = openDb(':memory:');
    const { spied, sql } = spyOn(db);
    recallAnyRules(spied, 'translation', 'k');
    const plan = planOf(db, sql[0]!).join(' | ');

    expect(plan).toMatch(/SEARCH ai_memory USING INDEX idx_ai_memory_key \(kind=\? AND key_hash=\?\)/);
    expect(plan).not.toMatch(/SCAN/);
  });
});

describe('asking whether AI memory could answer at all', () => {
  it('is an index search by key and by variant key, never a scan', () => {
    const db = openDb(':memory:');
    const { spied, sql } = spyOn(db);
    expect(mayBeRemembered(spied, { i: 0, s: 'Search' })).toBe(false);
    expect(sql).toHaveLength(2);
    const [exact, variant] = sql.map((text) => planOf(db, text).join(' | '));

    expect(exact).toMatch(/SEARCH ai_memory USING (COVERING )?INDEX idx_ai_memory_key \(kind=\? AND key_hash=\?\)/);
    expect(variant).toMatch(/SEARCH ai_memory USING (COVERING )?INDEX idx_ai_memory_variant \(kind=\? AND variant_hash=\?\)/);
    expect(`${exact} ${variant}`).not.toMatch(/SCAN/);
  });
});

describe('judging lookups are tag-independent and index-served', () => {
  it('reads both stores by source_hash, the variant indexes and the skeleton index, never by scan', () => {
    const db = openDb(':memory:');
    const { spied, sql } = spyOn(db);
    const submission = { id: 1, source: 'Search', translation: 'Ara' };
    judgeWordings(spied, submission);
    glossaryVariantEntries(spied, submission);
    glossarySkeletonEntries(spied, sourceSkeletonHash('%s/%d')!);

    const lookups = sql.filter((text) => text.includes('FROM glossary_entries'));
    // Sözlük by variant key and by source, memory by hash; variant (term, memory), skeleton (term, memory)
    expect(lookups.length).toBe(7);
    for (const text of lookups) {
      expect(text).not.toContain('tag_id');
      const plan = planOf(db, text).join(' | ');
      expect(plan, text).not.toMatch(/SCAN glossary_entries(?! USING)/);
    }
    const plan = (needle: string, pos: string): string =>
      planOf(db, lookups.find((text) => text.includes(needle) && text.includes(pos))!).join(' | ');
    expect(plan('source_variant_hash(source_text, source_plural)', 'pos IS NULL')).toContain('idx_glossary_variant');
    expect(plan('source_variant_hash(source_text, NULL)', 'pos IS NOT NULL')).toContain('idx_glossary_term_variant');
    expect(plan('source_skeleton_hash', 'pos IS NULL')).toContain('idx_glossary_skeleton');
    expect(plan('source_skeleton_hash', 'pos IS NOT NULL')).toContain('idx_glossary_skeleton');
    const memory = lookups.find(
      (text) => text.includes('source_hash = ?') && text.includes('pos IS NULL AND ignored = 0'),
    )!;
    expect(planOf(db, memory).join(' | ')).toContain('idx_glossary_source');
  });
});

describe('polyglots requests queries (migration 25)', () => {
  it('use idx_polyglots_published_at and idx_polyglots_status_published without table scans or temp b-trees', () => {
    const db = openDb(':memory:');
    const listPlan = planOf(db, LIST_POLYGLOTS_SQL).join(' | ');
    expect(listPlan).toContain('idx_polyglots_published_at');
    expect(listPlan).not.toMatch(/SCAN polyglots_requests(?! USING)/);
    expect(listPlan).not.toContain('TEMP B-TREE');

    const openPlan = planOf(db, OPEN_POLYGLOTS_SQL).join(' | ');
    expect(openPlan).toContain('idx_polyglots_status_published');
    expect(openPlan).not.toMatch(/SCAN polyglots_requests(?! USING)/);
    expect(openPlan).not.toContain('TEMP B-TREE');
  });
});

describe('the pipeline listing (migration 28)', () => {
  const db = openDb(':memory:');

  it.each([
    ['page', PIPELINE_PAGE_SQL],
    ['status page', PIPELINE_STATUS_PAGE_SQL],
    ['counts', PIPELINE_COUNTS_SQL],
  ])('walks idx_pipeline_projects_list for the %s, with no scan and no sort', (_name, sql) => {
    const plan = planOf(db, sql).join(' | ');
    expect(plan).toContain('idx_pipeline_projects_list');
    expect(plan).not.toContain('SCAN');
    expect(plan).not.toContain('TEMP B-TREE');
  });

  it('finds the sub-projects of a page by their project', () => {
    const plan = planOf(db, pipelineSubsSql(3)).join(' | ');
    expect(plan).toContain('idx_pipeline_subprojects_ref');
    expect(plan).not.toContain('SCAN');
  });

  it('searches an index for every read a resume makes', () => {
    const { spied, sql } = spyOn(db);
    getRun(spied, 'queue');
    storedProjects(spied, 'r');
    subStatuses(spied, 1);
    unknownRows(spied, 'r');
    finalTranslationIds(spied, 'r', ['x']);
    expect(sql).toHaveLength(5);
    for (const text of sql) {
      const plan = planOf(db, text).join(' | ');
      expect(plan).toMatch(/SEARCH .* USING/);
      expect(plan).not.toContain('SCAN');
    }
  });
});

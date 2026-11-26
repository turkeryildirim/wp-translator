import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { importProject } from '../src/project/import.ts';
import { checkTranslation } from '../src/quality/check.ts';
import {
  createReplacer,
  executeMultiProjectReplace,
  searchMultiProjectUnits,
} from '../src/server/multiReplace.ts';
import * as multi from '../src/server/multiReplace.ts';
import * as review from '../src/server/review.ts';
import {
  MAX_FUZZY_SOURCE_LENGTH,
  listUnits,
  overrideCheck,
  recomputeBlocked,
  replaceInTranslations,
  saveUnit,
  unitDetail,
} from '../src/server/review.ts';
import { sourceHash } from '../src/glossary/key.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
});

let db: Db;
let projectId: number;
const ALL = { filter: { view: 'all' as const } };

const msgstrs = (): string[] =>
  (db.prepare(`SELECT msgstr FROM translation_units ORDER BY ordinal`).all() as { msgstr: string }[]).map((r) => r.msgstr);

beforeEach(() => {
  db = openDb(':memory:');
  projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'p', translateUrl: 't', name: 'P' },
    catalogue([
      { msgid: 'One', msgstr: 'Eklenti bir' },
      { msgid: 'Two', msgstr: 'Eklenti iki' },
    ]),
  );
});

describe('the replacement is literal', () => {
  it.each(['$&', '$$', '$`', "$'", '$1'])('writes %s as typed in a project replace', (token) => {
    replaceInTranslations(db, projectId, ALL, 'Eklenti', token);
    expect(msgstrs()).toEqual([`${token} bir`, `${token} iki`]);
  });

  it.each(['$&', '$$', '$`', "$'"])('writes %s as typed when matching case-insensitively', (token) => {
    replaceInTranslations(db, projectId, ALL, 'eklenti', token, false, false);
    expect(msgstrs()).toEqual([`${token} bir`, `${token} iki`]);
  });

  it.each([true, false])('writes $$ as typed in a cross-project replace (caseSensitive=%s)', (caseSensitive) => {
    executeMultiProjectReplace(db, { findText: caseSensitive ? 'Eklenti' : 'eklenti', replaceText: '$$&', caseSensitive });
    expect(msgstrs()).toEqual(['$$& bir', '$$& iki']);
    expect(createReplacer('a', '$&', caseSensitive)('a')).toBe('$&');
  });

  it('keeps one copy of the Turkish regex builder', () => {
    // The review module used to carry its own; it must reuse the exported one.
    expect(typeof multi.turkishRegex).toBe('function');
    expect('turkishRegex' in review).toBe(false);
  });
});

describe('replacing across projects', () => {
  const many = (n: number, text: (i: number) => string): number =>
    importProject(
      db,
      { family: 'plugin', projectPath: `big${n}`, translateUrl: `big${n}`, name: 'Big' },
      catalogue(Array.from({ length: n }, (_, i) => ({ msgid: `S${i}`, msgstr: text(i) }))),
    );

  it('does not stop at a cap or at a batch boundary', () => {
    many(2500, () => 'Eklenti x');
    const result = executeMultiProjectReplace(db, { findText: 'Eklenti', replaceText: 'Uzantı' });

    // 2500 here plus the two from the fixture project: more than any one batch.
    expect(result).toMatchObject({ matched: 2502, changed: 2502, projectCount: 2 });
    expect(db.prepare(`SELECT count(*) AS n FROM translation_units WHERE msgstr LIKE '%Eklenti%'`).get()).toEqual({ n: 0 });
  });

  it('applies a replacement that contains the search text once per unit', () => {
    executeMultiProjectReplace(db, { findText: 'Eklenti', replaceText: 'Eklenti Eklenti' });
    expect(msgstrs()).toEqual(['Eklenti Eklenti bir', 'Eklenti Eklenti iki']);
  });

  it('pages in the same order as the full result, with a stable total', () => {
    many(30, (i) => `Eklenti ${i}`);
    const full = searchMultiProjectUnits(db, { findText: 'Eklenti', replaceText: 'U', limit: 1000 });
    expect(full.total).toBe(32);

    const pages = [0, 10, 20, 30].flatMap((offset) =>
      searchMultiProjectUnits(db, { findText: 'Eklenti', replaceText: 'U', limit: 10, offset }).matches.map((m) => m.id),
    );
    expect(pages).toEqual(full.matches.map((m) => m.id));
    expect(searchMultiProjectUnits(db, { findText: 'Eklenti', replaceText: 'U', limit: 10, offset: 30 }).total).toBe(32);
  });

  it('does not count a unit the replacement would leave unchanged', () => {
    const result = searchMultiProjectUnits(db, { findText: 'Eklenti', replaceText: 'Eklenti' });
    expect(result).toMatchObject({ total: 0, matches: [] });
  });

  it('treats % and _ in the search text literally', () => {
    importProject(
      db,
      { family: 'plugin', projectPath: 'w', translateUrl: 'w', name: 'W' },
      catalogue([{ msgid: 'Pct', msgstr: '100% hazır' }, { msgid: 'Und', msgstr: 'abc' }]),
    );
    const result = searchMultiProjectUnits(db, { findText: '_', replaceText: '-', caseSensitive: true });
    expect(result.total).toBe(0);
  });

  it('takes a list of ids past the statement parameter limit', () => {
    const id = many(1200, () => 'Eklenti');
    const ids = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).all(id) as { id: number }[]).map((r) => r.id);
    const result = executeMultiProjectReplace(db, { unitIds: ids, findText: 'Eklenti', replaceText: 'U' });
    expect(result.changed).toBe(1200);
    // And a project-scoped bulk action over the same ids.
    expect(replaceInTranslations(db, id, { ids }, 'U', 'V', true).matched).toBe(1200);
  });
});

describe('the stored blocked flag', () => {
  const broken = { msgid: 'Use %1$s and %2$s', msgstr: 'Yalnızca %s kullan' };
  let unitId: number;
  let brokenProject: number;

  beforeEach(() => {
    brokenProject = importProject(
      db,
      { family: 'meta', projectPath: 'b', translateUrl: 'b' },
      catalogue([broken]),
    );
    unitId = listUnits(db, brokenProject).rows[0]!.id;
  });

  const column = (): number =>
    (db.prepare(`SELECT blocked FROM translation_units WHERE id = ?`).get(unitId) as { blocked: number }).blocked;

  it('is cleared by overriding the rule, without saving again', () => {
    expect(column()).toBe(1);
    const rule = checkTranslation({ ordinal: 0, ...broken })[0]!.rule;

    overrideCheck(db, unitId, rule, 'kaynak hatalı');

    expect(column()).toBe(0);
    expect(listUnits(db, brokenProject, { view: 'blocked' }).total).toBe(0);
  });

  it('is repaired from the live checks by recomputeBlocked', () => {
    const rule = checkTranslation({ ordinal: 0, ...broken })[0]!.rule;
    // Drift: an exception recorded behind the helper's back, and a stale flag on a clean unit.
    db.prepare(`INSERT INTO qa_exceptions (unit_id, rule, reason) VALUES (?, ?, 'x')`).run(unitId, rule);
    db.prepare(`UPDATE translation_units SET blocked = 1 WHERE project_id = ?`).run(projectId);

    expect(recomputeBlocked(db, projectId)).toBe(2);
    expect(recomputeBlocked(db)).toBe(1);
    expect(column()).toBe(0);
    // Nothing left to repair.
    expect(recomputeBlocked(db)).toBe(0);
  });

  it('answers a missing unit with a not-found error', () => {
    expect(() => overrideCheck(db, 999_999, 'rule', 'why')).toThrow(/No translation unit/);
  });

  it('survives saveUnit', () => {
    const rule = checkTranslation({ ordinal: 0, ...broken })[0]!.rule;
    overrideCheck(db, unitId, rule, 'x');
    saveUnit(db, unitId, {});
    expect(column()).toBe(0);
  });
});

describe('unit detail on long sources', () => {
  let detailCount = 0;
  const memory = (source: string, translation: string): void => {
    const tag = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
       VALUES (?, ?, ?, ?, 'owner')`,
    ).run(sourceHash(source, undefined), source, tag, translation);
  };
  const detail = (msgid: string) => {
    detailCount += 1;
    const id = importProject(
      db,
      { family: 'plugin', projectPath: `d${detailCount}`, translateUrl: `d${detailCount}` },
      catalogue([{ msgid }]),
    );
    const unit = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).get(id) as { id: number }).id;
    return unitDetail(db, unit);
  };

  it('offers a near match up to the cap', () => {
    const base = 'word '.repeat(MAX_FUZZY_SOURCE_LENGTH / 5 - 1);
    memory(`${base}one`, 'yakın');
    expect(detail(`${base}two`).suggestions.map((s) => s.translation)).toEqual(['yakın']);
  });

  it('skips fuzzy matching above the cap but still offers the exact match', () => {
    const base = 'word '.repeat(MAX_FUZZY_SOURCE_LENGTH / 5 + 5);
    memory(`${base}one`, 'yakın');
    memory(`${base}two`, 'tam');

    expect(detail(`${base}two`).suggestions.map((s) => s.translation)).toEqual(['tam']);
  });

  it('examines the closest candidates first, not whichever rows SQLite visits first', () => {
    // More candidates than the 400-row examination limit, the real near match
    // inserted last. Without an ORDER BY the limit cuts it off.
    for (let i = 0; i < 450; i += 1) memory(`The settings of the whole plugin system ${i % 10}${'x'.repeat(i % 3)}`, `T${i}`);
    memory('Save the settings for this page 6', 'yakın');

    expect(detail('Save the settings for this page 5').suggestions.map((s) => s.translation)).toEqual(['yakın']);
  });

  it('answers 404 for a unit that does not exist', () => {
    expect(() => unitDetail(db, 999_999)).toThrow(/No translation unit/);
  });
});

describe('query plans', () => {
  it('looks picked ids up by key rather than scanning the units', () => {
    const plan = (
      db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT count(*) FROM translation_units u
            WHERE u.project_id = ? AND u.id IN (SELECT value FROM json_each(?))`,
        )
        .all(projectId, '[1,2]') as { detail: string }[]
    ).map((row) => row.detail);

    expect(plan.some((line) => /SCAN (u|translation_units)\b/.test(line))).toBe(false);
    expect(plan.some((line) => /SEARCH (u|translation_units)/.test(line))).toBe(true);
  });
});

describe('a replacement that empties a translation behaves like saving an empty one', () => {
  const row = (ordinal: number) =>
    db
      .prepare(
        `SELECT msgstr, msgstr_plural AS plural, state, blocked, provenance
           FROM translation_units WHERE ordinal = ?`,
      )
      .get(ordinal) as {
      msgstr: string | null;
      plural: string | null;
      state: string;
      blocked: number;
      provenance: string | null;
    };

  it('matches saveUnit for the project replace and counts it', () => {
    const result = replaceInTranslations(db, projectId, ALL, 'Eklenti bir', '');
    expect(result).toMatchObject({ matched: 1, changed: 1, cleared: 1, blocked: 0 });

    const replaced = row(0);
    expect(replaced).toMatchObject({ msgstr: null, plural: null, state: 'untranslated', blocked: 0, provenance: null });

    // The very same state saveUnit leaves for an empty edit.
    const unitId = (db.prepare(`SELECT id FROM translation_units WHERE ordinal = 1`).get() as { id: number }).id;
    saveUnit(db, unitId, { msgstr: '' });
    expect({ ...row(1) }).toEqual(replaced);
  });

  it('does not clear anything on a preview', () => {
    const result = replaceInTranslations(db, projectId, ALL, 'Eklenti bir', '', true);
    expect(result).toMatchObject({ matched: 1, changed: 0, cleared: 0 });
    expect(row(0).msgstr).toBe('Eklenti bir');
  });

  it('matches saveUnit for the cross-project replace and counts it', () => {
    const result = executeMultiProjectReplace(db, { findText: 'Eklenti iki', replaceText: '' });
    expect(result).toMatchObject({ matched: 1, changed: 1, cleared: 1, blocked: 0 });
    expect(row(1)).toMatchObject({ msgstr: null, plural: null, state: 'untranslated', blocked: 0, provenance: null });
  });
});

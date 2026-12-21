import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { importProject } from '../src/project/import.ts';
import { QUALITY_RULES_VERSION } from '../src/quality/check.ts';
import { BLOCKED_RULES_KEY, recomputeBlockedIfRulesChanged } from '../src/server/review.ts';
import { startServer } from '../src/server/http.ts';
import { getAppSetting, setAppSetting } from '../src/db/appSettings.ts';
import type { TranslationUnit } from '../src/po/types.ts';

function seeded() {
  const db = openDb(':memory:');
  importProject(
    db,
    { family: 'plugin', projectPath: 'p', translateUrl: 't', name: 'P' },
    {
      headers: {},
      units: [
        // A newline-count difference is a warning, not a blocking violation.
        { ordinal: 0, msgid: 'Line one\nLine two', msgstr: 'Tek satır' },
        { ordinal: 1, msgid: 'Fine', msgstr: 'Güzel' },
      ] as TranslationUnit[],
    },
  );
  // Simulate a database written under older rules: both rows stored as passing,
  // with edits timestamps and state that must survive the recompute.
  db.prepare(`UPDATE translation_units SET blocked = 0, state = 'review', msgstr = msgstr, updated_at = '2020-01-01 00:00:00'`).run();
  return db;
}

const snapshot = (db: ReturnType<typeof openDb>) =>
  db.prepare(`SELECT id, msgstr, state, updated_at, provenance FROM translation_units ORDER BY id`).all();
const blocked = (db: ReturnType<typeof openDb>) =>
  (db.prepare(`SELECT blocked FROM translation_units ORDER BY id`).all() as { blocked: number }[]).map((r) => r.blocked);

describe('one-off recompute of the stored blocked column', () => {
  it('recomputes when the marker is absent, then stores it', () => {
    const db = seeded();
    expect(getAppSetting(db, BLOCKED_RULES_KEY)).toBeNull();

    expect(recomputeBlockedIfRulesChanged(db)).toBe(0);

    expect(blocked(db)).toEqual([0, 0]);
    expect(getAppSetting(db, BLOCKED_RULES_KEY)).toBe(QUALITY_RULES_VERSION);
  });

  it('runs exactly once: a matching marker leaves the column alone', () => {
    const db = seeded();
    recomputeBlockedIfRulesChanged(db);
    db.prepare(`UPDATE translation_units SET blocked = 0`).run();

    expect(recomputeBlockedIfRulesChanged(db)).toBeNull();
    expect(blocked(db)).toEqual([0, 0]);
  });

  it('runs again when the marker differs from the version', () => {
    const db = seeded();
    setAppSetting(db, BLOCKED_RULES_KEY, 'older');
    expect(recomputeBlockedIfRulesChanged(db)).toBe(0);
    expect(getAppSetting(db, BLOCKED_RULES_KEY)).toBe(QUALITY_RULES_VERSION);
  });

  it('touches only the blocked column', () => {
    const db = seeded();
    const before = snapshot(db);
    recomputeBlockedIfRulesChanged(db);
    expect(snapshot(db)).toEqual(before);
  });

  it('happens when the server starts', () => {
    const db = seeded();
    const server = startServer({ db, port: 0 });
    server.close();
    expect(blocked(db)).toEqual([0, 0]);
    expect(getAppSetting(db, BLOCKED_RULES_KEY)).toBe(QUALITY_RULES_VERSION);
  });
});

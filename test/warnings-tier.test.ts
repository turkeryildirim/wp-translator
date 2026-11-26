import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { importProject } from '../src/project/import.ts';
import { bulkApprove } from '../src/server/projects.ts';
import { listUnits, saveUnit } from '../src/server/review.ts';
import type { TranslationUnit } from '../src/po/types.ts';

function setup() {
  const db = openDb(':memory:');
  const projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'p', translateUrl: 't', name: 'P' },
    {
      headers: {},
      units: [
        { ordinal: 0, msgid: 'Save changes.', msgstr: 'Değişiklikleri kaydet' },
        { ordinal: 1, msgid: 'Fine', msgstr: 'Güzel' },
      ] as TranslationUnit[],
    },
  );
  return { db, projectId };
}

describe('the warning tier', () => {
  it('lists warnings beside failures without blocking anything', () => {
    const { db, projectId } = setup();
    const rows = listUnits(db, projectId).rows;
    const flagged = rows.find((r) => r.msgid === 'Save changes.')!;
    const fine = rows.find((r) => r.msgid === 'Fine')!;

    expect(flagged.warnings.map((w) => w.rule)).toEqual(['terminal-punctuation']);
    expect(flagged.failures).toEqual([]);
    expect(fine.warnings).toEqual([]);

    const blocked = db.prepare(`SELECT blocked FROM translation_units WHERE id = ?`).get(flagged.id) as { blocked: number };
    expect(blocked.blocked).toBe(0);
  });

  it('does not stop a save, an approval or a bulk approve', () => {
    const { db, projectId } = setup();
    const flagged = listUnits(db, projectId).rows.find((r) => r.msgid === 'Save changes.')!;

    const saved = saveUnit(db, flagged.id, { msgstr: 'Değişiklikleri kaydet' }, true);
    expect(saved.blocked).toBeUndefined();
    expect(saved.unit.state).toBe('ok');
    expect(saved.unit.warnings.length).toBe(1);

    const result = bulkApprove(db, [flagged.id]);
    expect(result).toEqual({ approved: 1, refused: 0 });
  });

  it('has an empty list for a unit with no translation', () => {
    const db = openDb(':memory:');
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'p', translateUrl: 't' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Hello' }] as TranslationUnit[] },
    );
    expect(listUnits(db, projectId).rows[0]!.warnings).toEqual([]);
  });
});

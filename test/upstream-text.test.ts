import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { importProject, replaceUnits } from '../src/project/import.ts';
import { listUnits, saveUnit, unitDetail } from '../src/server/review.ts';
import type { TranslationUnit } from '../src/po/types.ts';

const units = (): TranslationUnit[] =>
  [
    { ordinal: 0, msgid: 'Save', msgstr: 'Kaydet' },
    { ordinal: 1, msgid: '%d item', msgidPlural: '%d items', msgstr: '%d öğe', msgstrPlural: '%d öğe' },
    { ordinal: 2, msgid: 'Cancel' },
  ] as TranslationUnit[];

function setup() {
  const db = openDb(':memory:');
  const projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'p', translateUrl: 't' },
    { headers: {}, units: units() },
  );
  const id = (msgid: string) => listUnits(db, projectId).rows.find((r) => r.msgid === msgid)!.id;
  return { db, projectId, id };
}

describe('the upstream translation', () => {
  it('is stored on import and returned in the unit detail', () => {
    const { db, id } = setup();
    expect(unitDetail(db, id('Save')).upstreamMsgstr).toBe('Kaydet');
    const plural = unitDetail(db, id('%d item'));
    expect(plural.upstreamMsgstr).toBe('%d öğe');
    expect(plural.upstreamMsgstrPlural).toBe('%d öğe');
  });

  it('is null for what the service had not translated', () => {
    const { db, id } = setup();
    expect(unitDetail(db, id('Cancel')).upstreamMsgstr).toBeNull();
  });

  it('is never overwritten by a local edit', () => {
    const { db, id } = setup();
    saveUnit(db, id('Save'), { msgstr: 'Sakla' }, false);
    saveUnit(db, id('Cancel'), { msgstr: 'İptal' }, false);

    expect(unitDetail(db, id('Save')).upstreamMsgstr).toBe('Kaydet');
    expect(unitDetail(db, id('Cancel')).upstreamMsgstr).toBeNull();
  });

  it('is refreshed from the catalogue on reload', () => {
    const { db, projectId } = setup();
    db.prepare(`DELETE FROM translation_units WHERE project_id = ?`).run(projectId);
    replaceUnits(db, projectId, {
      headers: {},
      units: [{ ordinal: 0, msgid: 'Save', msgstr: 'Kaydet!' }] as TranslationUnit[],
    });
    const row = listUnits(db, projectId).rows[0]!;
    expect(unitDetail(db, row.id).upstreamMsgstr).toBe('Kaydet!');
  });
});

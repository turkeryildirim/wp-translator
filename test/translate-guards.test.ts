import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { importProject } from '../src/project/import.ts';
import { checkTranslation } from '../src/quality/check.ts';
import { overrideCheck, saveUnit } from '../src/server/review.ts';
import { reloadProject, removeProject } from '../src/server/projects.ts';
import {
  isTranslating,
  startTranslation,
  stopTranslation,
  translateProgress,
} from '../src/server/translate.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider } from '../src/translate/types.ts';

const catalogue = (msgids: string[]): Catalogue => ({
  headers: {},
  units: msgids.map((msgid, ordinal) => ({ ordinal, msgid }) as TranslationUnit),
});

const settled = () =>
  new Promise<void>((resolve) => {
    const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
    tick();
  });

/** A provider that answers only when the test lets it, so the run can be held mid-flight. */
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
      return request.items.map((item) => ({ i: item.i, t: `TR:${item.s}` }));
    },
  };
  return { provider, release, inside, aborted: () => signal?.aborted };
};

let db: Db;
let projectId: number;
let otherId: number;

const unit = (msgid: string) =>
  db
    .prepare(`SELECT id, msgstr, state, provenance, blocked FROM translation_units WHERE msgid = ?`)
    .get(msgid) as { id: number; msgstr: string | null; state: string; provenance: string | null; blocked: number };

beforeEach(async () => {
  // A previous test's run must be over before the next starts: the state is global.
  stopTranslation();
  await settled();
  db = openDb(':memory:');
  projectId = importProject(db, { family: 'plugin', projectPath: 'p', translateUrl: 't' }, catalogue(['Save', 'Cancel']));
  otherId = importProject(db, { family: 'plugin', projectPath: 'q', translateUrl: 'u' }, catalogue(['Other']));
});

describe('a run does not overwrite what the owner did meanwhile', () => {
  it('keeps an edit made while the model was working', async () => {
    const { provider, release, inside } = gated();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await inside;

    saveUnit(db, unit('Save').id, { msgstr: 'Kaydet' });
    release();
    await settled();

    expect(unit('Save')).toMatchObject({ msgstr: 'Kaydet', provenance: 'human' });
    expect(unit('Cancel')).toMatchObject({ msgstr: 'TR:Cancel', provenance: 'ai' });
    expect(translateProgress()).toMatchObject({ translated: 1, skippedChanged: 1 });
  });

  it('keeps an approval made while the model was working', async () => {
    // Approval needs a translation to approve, so this unit is already in review.
    saveUnit(db, unit('Save').id, { msgstr: 'Eski' });
    const { provider, release, inside } = gated();
    startTranslation(db, projectId, { provider, lanes: 1, scope: 'waiting' });
    await inside;

    saveUnit(db, unit('Save').id, {}, true);
    release();
    await settled();

    expect(unit('Save')).toMatchObject({ msgstr: 'Eski', state: 'ok' });
    expect(translateProgress().skippedChanged).toBe(1);
  });

  it('notices a change that left the timestamp alone', async () => {
    // updated_at has one-second resolution, so an edit in the same second is
    // invisible to it. The text comparison is what catches that.
    const { provider, release, inside } = gated();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await inside;

    db.prepare(`UPDATE translation_units SET msgstr = 'Elle', updated_at = (
                  SELECT updated_at FROM translation_units WHERE msgid = 'Save') WHERE msgid = 'Save'`).run();
    release();
    await settled();

    expect(unit('Save').msgstr).toBe('Elle');
  });

  it('respects a recorded exception when it stores the blocked flag', async () => {
    const msgid = 'Use %1$s and %2$s';
    const broken = 'Yalnızca %s kullan';
    const rule = checkTranslation({ ordinal: 0, msgid, msgstr: broken })[0]!.rule;
    const id = importProject(db, { family: 'plugin', projectPath: 'r', translateUrl: 'v' }, catalogue([msgid]));
    const unitId = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).get(id) as { id: number }).id;
    overrideCheck(db, unitId, rule, 'kaynak hatalı');

    const provider: TranslationProvider = {
      name: 'stub',
      translate: (request) => Promise.resolve(request.items.map((item) => ({ i: item.i, t: broken }))),
    };
    startTranslation(db, id, { provider, lanes: 1 });
    await settled();

    expect(unit(msgid).blocked).toBe(0);
    expect(translateProgress()).toMatchObject({ translated: 1, flagged: 0 });
  });

  it('selects more ids than a statement has host parameters', async () => {
    const many = Array.from({ length: 2000 }, (_, n) => `S${n}`);
    const id = importProject(db, { family: 'plugin', projectPath: 'big', translateUrl: 'w' }, catalogue(many));
    const ids = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).all(id) as { id: number }[]).map((r) => r.id);
    const provider: TranslationProvider = {
      name: 'stub',
      translate: (request) => Promise.resolve(request.items.map((item) => ({ i: item.i, t: 'x' }))),
    };

    startTranslation(db, id, { provider, lanes: 3, staggerMs: 0, scope: 'selected', ids, chunkSize: 500, chunkChars: 1e9 });
    await settled();

    expect(translateProgress()).toMatchObject({ total: 2000, translated: 2000 });
    // Over a second of CPU on its own; the default limit fails on a busy machine.
  }, 15_000);
});

describe('a run holds its project', () => {
  it('refuses to reload or remove the project while it runs', async () => {
    const { provider, release, inside } = gated();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await inside;

    expect(isTranslating(projectId)).toBe(true);
    expect(isTranslating(otherId)).toBe(false);
    await expect(reloadProject(db, projectId)).rejects.toThrow(/çeviri/);
    expect(() => removeProject(db, projectId)).toThrow(/çeviri/);
    expect(db.prepare(`SELECT count(*) AS n FROM projects WHERE id = ?`).get(projectId)).toEqual({ n: 1 });

    // Another project is not held by it.
    removeProject(db, otherId);
    expect(db.prepare(`SELECT count(*) AS n FROM projects WHERE id = ?`).get(otherId)).toEqual({ n: 0 });

    release();
    await settled();
    removeProject(db, projectId);
    expect(db.prepare(`SELECT count(*) AS n FROM projects WHERE id = ?`).get(projectId)).toEqual({ n: 0 });
  });
});

describe('stopping a run', () => {
  it('only stops the run that belongs to the project asked about', async () => {
    const { provider, release, inside, aborted } = gated();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await inside;

    stopTranslation(otherId);
    expect(aborted()).toBe(false);
    expect(translateProgress().running).toBe(true);

    stopTranslation(projectId);
    expect(aborted()).toBe(true);
    release();
    await settled();
  });
});

describe('a failed chunk', () => {
  it('is recorded in system_logs with engine, model and project', async () => {
    const provider: TranslationProvider = {
      name: 'stub',
      translate: () => Promise.reject(new Error('quota exhausted')),
    };
    db.prepare(`UPDATE projects SET name = 'Benim Eklentim' WHERE id = ?`).run(projectId);

    startTranslation(db, projectId, { provider, lanes: 1, engine: 'claude', model: 'sonnet-x' });
    await settled();

    expect(translateProgress().errors).toHaveLength(1);
    const [entry] = listSystemLogs(db).entries;
    expect(entry).toMatchObject({ level: 'error', category: 'translate' });
    expect(entry!.message).toMatch(/claude\/sonnet-x/);
    expect(entry!.message).toMatch(/Benim Eklentim/);
    expect(entry!.message).toMatch(/quota exhausted/);
  });

  it('is not logged when the owner stopped the run', async () => {
    const hung: TranslationProvider = {
      name: 'stub',
      translate: (_request, signal) =>
        new Promise((_, reject) => {
          signal?.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    };
    startTranslation(db, projectId, { provider: hung, lanes: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    stopTranslation(projectId);
    await settled();

    expect(listSystemLogs(db).entries).toHaveLength(0);
  });
});

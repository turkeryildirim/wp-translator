import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import { proposeTranslations } from '../src/server/propose.ts';
import { saveStyleRule } from '../src/server/tags.ts';
import { startTranslation, translateProgress } from '../src/server/translate.ts';
import { buildPrompt } from '../src/translate/prompt.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

/**
 * Owner's order: Sözlük → Terim Bankası → AI Hafızası → AI, and every AI
 * operation leaves one info row in system_logs.
 */

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((unit, ordinal) => ({ ordinal, msgid: '', ...unit }) as TranslationUnit),
});

const stub = (): TranslationProvider & { calls: TranslationRequest[]; asked: string[] } => {
  const calls: TranslationRequest[] = [];
  const asked: string[] = [];
  return {
    name: 'stub',
    calls,
    asked,
    translate(request) {
      calls.push(request);
      for (const item of request.items) asked.push(item.s);
      return Promise.resolve(request.items.map((item) => ({ i: item.i, t: `TR ${item.s}` })));
    },
  };
};

const settled = () =>
  new Promise<void>((resolve) => {
    const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
    tick();
  });

let db: Db;
let tag: number;

const entry = (source: string, pos: string | null, translation: string): void => {
  db.prepare(
    `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
     VALUES (?, ?, ?, ?, ?, 'owner')`,
  ).run(sourceHash(source), source, pos, tag, translation);
};

const logs = (category: string) =>
  (
    db.prepare(`SELECT level, message, details FROM system_logs WHERE category = ? ORDER BY id`).all(category) as {
      level: string;
      message: string;
      details: string;
    }[]
  ).map((row) => ({ ...row, details: JSON.parse(row.details) as Record<string, unknown> }));

beforeEach(() => {
  db = openDb(':memory:');
  tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
});

describe('a translation run starts with the glossary stores', () => {
  it('fills from Sözlük and Terim Bankası first and sends only the rest to the model', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/a', translateUrl: 'a' },
      catalogue([{ msgid: 'Cancel' }, { msgid: 'Delete' }, { msgid: 'Save' }, { msgid: 'Edit' }]),
    );
    entry('Cancel', 'verb', 'Vazgeç'); // Sözlük
    entry('Delete', null, 'Sil'); // Terim Bankası

    const provider = stub();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await settled();

    expect(provider.asked.sort()).toEqual(['Edit', 'Save']);
    expect(translateProgress()).toMatchObject({ filledByGlossary: 2, total: 2, translated: 2 });
    const row = (msgid: string) =>
      db.prepare(`SELECT msgstr, state, provenance FROM translation_units WHERE msgid = ?`).get(msgid);
    // Exact Sözlük / Terim Bankası matches are approved; the model's answer waits.
    expect(row('Cancel')).toEqual({ msgstr: 'Vazgeç', state: 'review', provenance: 'glossary' });
    expect(row('Delete')).toEqual({ msgstr: 'Sil', state: 'review', provenance: 'glossary' });
    expect(row('Save')).toMatchObject({ provenance: 'ai', state: 'review' });
  });

  it('a Sözlük variant (case) waits; a Terim Bankası exact under a foreign tag fills and waits too', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/v', translateUrl: 'v' },
      catalogue([{ msgid: 'Search' }, { msgid: 'Delete' }]),
    );
    entry('search', 'verb', 'Ara'); // Sözlük, differs by case only
    // Terim Bankası under a tag the project does not carry.
    const other = Number(db.prepare(`INSERT INTO tags (name) VALUES ('other')`).run().lastInsertRowid);
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Delete', NULL, ?, 'Sil', 'trusted')`,
    ).run(sourceHash('Delete'), other);
    startTranslation(db, projectId, { provider: stub(), lanes: 1 });
    await settled();
    const row = (msgid: string) =>
      db.prepare(`SELECT msgstr, state FROM translation_units WHERE msgid = ?`).get(msgid);
    expect(row('Search')).toEqual({ msgstr: 'Ara', state: 'review' });
    expect(row('Delete')).toEqual({ msgstr: 'Sil', state: 'review' });
  });

  it('conflicting Sözlük translations fill the first one into review', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/w', translateUrl: 'w' },
      catalogue([{ msgid: 'Post' }]),
    );
    entry('Post', 'noun', 'Yazı');
    entry('Post', 'verb', 'Gönder');
    startTranslation(db, projectId, { provider: stub(), lanes: 1 });
    await settled();
    expect(db.prepare(`SELECT msgstr, state FROM translation_units`).get()).toEqual({ msgstr: 'Yazı', state: 'review' });
  });

  it('an AI memory hit and a model answer both wait', async () => {
    const first = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/m1', translateUrl: 'm1' },
      catalogue([{ msgid: 'Save' }]),
    );
    startTranslation(db, first, { provider: stub(), lanes: 1, engine: 'claude', model: 'm1' });
    await settled();
    expect(db.prepare(`SELECT state, provenance FROM translation_units`).get()).toEqual({ state: 'review', provenance: 'ai' });
    const second = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/m2', translateUrl: 'm2' },
      catalogue([{ msgid: 'Save' }]),
    );
    const again = stub();
    startTranslation(db, second, { provider: again, lanes: 1, engine: 'claude', model: 'm1' });
    await settled();
    expect(again.asked).toEqual([]);
    expect(
      db.prepare(`SELECT state, provenance FROM translation_units WHERE project_id = ?`).get(second),
    ).toEqual({ state: 'review', provenance: 'ai' });
  });

  it('does not offer waiting units to the glossary and leaves a suggestion alone', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/b', translateUrl: 'b' },
      catalogue([{ msgid: 'Cancel', msgstr: 'İptal', suggestion: 'waiting' }]),
    );
    entry('Cancel', 'verb', 'Vazgeç');

    const provider = stub();
    startTranslation(db, projectId, { provider, lanes: 1 });
    await settled();

    // Scope 'untranslated' does not cover it; it is neither filled nor translated.
    expect(provider.asked).toEqual([]);
    expect(db.prepare(`SELECT msgstr, suggestion FROM translation_units`).get()).toEqual({
      msgstr: 'İptal',
      suggestion: 'waiting',
    });
  });

  it('re-translating waiting rows replaces the suggestion with the model’s text', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/b2', translateUrl: 'b2' },
      catalogue([{ msgid: 'Cancel', msgstr: 'İptal', suggestion: 'fuzzy' }]),
    );
    startTranslation(db, projectId, { provider: stub(), lanes: 1, scope: 'waiting' });
    await settled();
    expect(db.prepare(`SELECT msgstr, suggestion, provenance FROM translation_units`).get()).toEqual({
      msgstr: 'TR Cancel',
      suggestion: null,
      provenance: 'ai',
    });
  });

  it('a selected run only offers the selected untranslated rows to the glossary', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/c', translateUrl: 'c' },
      catalogue([{ msgid: 'Cancel' }, { msgid: 'Delete' }]),
    );
    entry('Cancel', 'verb', 'Vazgeç');
    entry('Delete', null, 'Sil');
    const cancel = (db.prepare(`SELECT id FROM translation_units WHERE msgid = 'Cancel'`).get() as { id: number }).id;

    const provider = stub();
    startTranslation(db, projectId, { provider, lanes: 1, scope: 'selected', ids: [cancel] });
    await settled();

    expect(translateProgress().filledByGlossary).toBe(1);
    expect(provider.asked).toEqual([]);
    expect(db.prepare(`SELECT state FROM translation_units WHERE msgid = 'Delete'`).get()).toEqual({ state: 'untranslated' });
  });
});

describe('every AI translation is logged, one row per unit', () => {
  it('records unit, project, source, result, engine, model and whether it came from memory', async () => {
    const first = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/d1', translateUrl: 'd1', name: 'Demo One' },
      catalogue([{ msgid: 'Save' }, { msgid: 'Edit' }]),
    );
    const provider = stub();
    startTranslation(db, first, { provider, lanes: 1, engine: 'claude', model: 'm1' });
    await settled();

    let rows = logs('translate').filter((row) => row.level === 'info');
    expect(rows).toHaveLength(2);
    expect(rows[0]!.details).toMatchObject({
      projectId: first,
      project: 'Demo One',
      source: 'Save',
      result: 'TR Save',
      engine: 'claude',
      model: 'm1',
      origin: 'model',
    });
    expect(typeof rows[0]!.details.unitId).toBe('number');

    // The same strings in another project come from the AI memory, and say so.
    const second = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/d2', translateUrl: 'd2' },
      catalogue([{ msgid: 'Save' }, { msgid: 'Edit' }]),
    );
    const again = stub();
    startTranslation(db, second, { provider: again, lanes: 1, engine: 'claude', model: 'm1' });
    await settled();

    expect(again.asked).toEqual([]);
    rows = logs('translate').filter((row) => row.level === 'info');
    expect(rows).toHaveLength(4);
    expect(rows.slice(2).map((row) => row.details.origin)).toEqual(['memory', 'memory']);
  });

  it('does not log what the glossary filled', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/e', translateUrl: 'e' },
      catalogue([{ msgid: 'Cancel' }]),
    );
    entry('Cancel', 'verb', 'Vazgeç');
    startTranslation(db, projectId, { provider: stub(), lanes: 1 });
    await settled();
    expect(logs('translate')).toEqual([]);
  });
});

describe('single-row propose', () => {
  const saving = () => {
    const seen: TranslationRequest[] = [];
    const provider: TranslationProvider = {
      name: 'stub',
      translate(request) {
        seen.push(request);
        return Promise.resolve(request.items.map((item) => ({ i: item.i, t: 'Çeviri', ...(item.p ? { tp: 'Çeviriler' } : {}) })));
      },
    };
    return { provider, seen };
  };

  it('sends the tag and global style guides, the developer comment, msgctxt and the plural', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/f', translateUrl: 'f' },
      catalogue([{ msgid: 'Order' }]),
    );
    setProjectTags(db, projectId, [tag]);
    saveStyleRule(db, null, 'GLOBAL: resmî dil kullan.');
    saveStyleRule(db, tag, 'ETİKET: kısa yaz.');

    const { provider, seen } = saving();
    await proposeTranslations(
      db,
      {
        projectPath: 'wp-plugins/f',
        items: [
          {
            id: 1,
            source: 'Order',
            sourcePlural: 'Orders',
            context: 'shop',
            comments: 'A purchase, not a sequence',
          },
        ],
      },
      { provider, engine: 'claude', model: 'm1' },
    );

    const request = seen[0]!;
    expect(request.items[0]).toMatchObject({ s: 'Order', p: 'Orders', c: 'shop', n: 'A purchase, not a sequence' });
    const prompt = buildPrompt(request.context);
    expect(prompt).toContain('GLOBAL: resmî dil kullan.');
    expect(prompt).toContain('ETİKET: kısa yaz.');
  });

  it('logs the AI answer with engine, model and origin, and writes nothing for a glossary answer', async () => {
    // In the default tag, which a project nobody imported is scoped to.
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Known', NULL, (SELECT id FROM tags WHERE name = 'wordpress'), 'Bilinen', 'trusted')`,
    ).run(sourceHash('Known'));
    const { provider } = saving();
    await proposeTranslations(
      db,
      { projectPath: 'wp-plugins/none', items: [{ id: 7, source: 'Known' }, { id: 8, source: 'Fresh' }] },
      { provider, engine: 'claude', model: 'm1' },
    );

    const rows = logs('propose');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ level: 'info' });
    expect(rows[0]!.details).toMatchObject({ unitId: 8, source: 'Fresh', result: 'Çeviri', engine: 'stub', model: 'm1', origin: 'model' });
  });
});

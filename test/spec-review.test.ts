import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject } from '../src/project/import.ts';
import { parsePo } from '../src/po/parse.ts';
import { startServer } from '../src/server/http.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/** Every Çeviri İnceleme action, through HTTP against a real server on :memory:. */

interface Row {
  id: number;
  msgid: string;
  msgstr: string | null;
  msgstrPlural: string | null;
  state: string;
  suggestion: string | null;
  provenance: string | null;
  blocked: number;
}
interface Page {
  rows: Row[];
  total: number;
  counts: Record<string, number>;
}

let db: Db;
let server: ReturnType<typeof startServer>;
let origin: string;
let projectId: number;

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: { Language: 'tr', 'Plural-Forms': 'nplurals=2; plural=n > 1;' },
  units: units.map((unit, ordinal) => ({ ordinal, msgid: '', ...unit }) as TranslationUnit),
});

const call = (path: string, init?: RequestInit) => fetch(`${origin}${path}`, init);
const post = (path: string, body: unknown) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const page = async (query = '') =>
  (await (await call(`/api/projects/${projectId}/units?${query}`)).json()) as Page;
const ids = async (query = '') => (await page(query)).rows.map((row) => row.msgid);
const idOf = (msgid: string): number =>
  (db.prepare(`SELECT id FROM translation_units WHERE project_id = ? AND msgid = ?`).get(projectId, msgid) as { id: number }).id;
const row = (msgid: string) =>
  db.prepare(`SELECT * FROM translation_units WHERE project_id = ? AND msgid = ?`).get(projectId, msgid) as Record<string, unknown>;

beforeEach(async () => {
  db = openDb(':memory:');
  projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: 'https://translate.wordpress.org/projects/wp-plugins/demo/dev/tr/default/' },
    catalogue([
      { msgid: 'Save', msgstr: 'Kaydet' }, // approved upstream
      { msgid: 'Image' }, // untranslated
      { msgid: 'Light', msgstr: 'Işık', suggestion: 'waiting' },
      { msgid: 'Bright', msgstr: 'İşık', suggestion: 'fuzzy' },
      { msgid: '%d item', msgidPlural: '%d items', msgstr: '%d öğe', msgstrPlural: '%d öğe' },
    ]),
  );
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  server.close();
  db.close();
});

describe('tabs', () => {
  it('lists each tab and counts it; Bekleyen excludes Fuzzy', async () => {
    const all = await page();
    expect(all.counts).toEqual({
      all: 5, untranslated: 1, waiting: 1, fuzzy: 1, translated: 2, blocked: 0, upstream: 2,
    });
    expect(await ids('view=all')).toHaveLength(5);
    expect(await ids('view=waiting')).toEqual(['Light']);
    expect(await ids('view=fuzzy')).toEqual(['Bright']);
    expect(await ids('view=translated')).toEqual(['Save', '%d item']);
    expect(await ids('view=untranslated')).toEqual(['Image']);
    expect(await ids('view=upstream')).toEqual(['Save', '%d item']);
    expect(await ids('view=blocked')).toEqual([]);
  });

  it('applies the search to the active tab', async () => {
    expect(await ids('view=waiting&q=ışık')).toEqual(['Light']);
    expect(await ids('view=fuzzy&q=ışık')).toEqual([]);
    expect((await page('view=fuzzy&q=ışık')).total).toBe(0);
  });
});

describe('search scope and case', () => {
  it('searches the source, the translation or both', async () => {
    expect(await ids('q=save')).toEqual(['Save']);
    expect(await ids('q=save&in=source')).toEqual(['Save']);
    expect(await ids('q=save&in=translation')).toEqual([]);
    expect(await ids('q=kaydet')).toEqual(['Save']);
    expect(await ids('q=kaydet&in=translation')).toEqual(['Save']);
    expect(await ids('q=kaydet&in=source')).toEqual([]);
  });

  it('folds the English source with fold: İ, I, ı and i are one letter', async () => {
    for (const needle of ['IMAGE', 'ımage', 'İmage', 'image']) {
      expect(await ids(`q=${encodeURIComponent(needle)}&in=source`), needle).toEqual(['Image']);
    }
  });

  it('folds the Turkish translation with fold_tr: I is ı and İ is i, and they stay apart', async () => {
    // 'Işık' (dotless) and 'İşık' (dotted) are different words in Turkish.
    expect(await ids(`q=${encodeURIComponent('IŞIK')}&in=translation`)).toEqual(['Light']);
    expect(await ids(`q=${encodeURIComponent('ışık')}&in=translation`)).toEqual(['Light']);
    expect(await ids(`q=${encodeURIComponent('İŞİK')}&in=translation`)).toEqual([]);
    expect(await ids(`q=${encodeURIComponent('işık')}&in=translation`)).toEqual(['Bright']);
    expect(await ids(`q=${encodeURIComponent('İŞIK')}&in=translation`)).toEqual(['Bright']);
  });

  it('is byte-exact when the case toggle is on', async () => {
    expect(await ids(`q=${encodeURIComponent('Işık')}&in=translation&case=1`)).toEqual(['Light']);
    expect(await ids(`q=${encodeURIComponent('ışık')}&in=translation&case=1`)).toEqual([]);
    expect(await ids('q=save&in=source&case=1')).toEqual([]);
    expect(await ids('q=Save&in=source&case=1')).toEqual(['Save']);
    // `%` and `_` are literal characters, not wildcards.
    expect(await ids('q=%25d&in=source&case=1')).toEqual(['%d item']);
    expect(await ids('q=%25x&in=source&case=1')).toEqual([]);
  });
});

describe('editing one row', () => {
  it('Kaydet saves to waiting and the suggestion is no longer a suggestion', async () => {
    const res = await post(`/api/units/${idOf('Bright')}`, { msgstr: 'Parlak' });
    const { unit } = (await res.json()) as { unit: Row };
    expect(unit).toMatchObject({ msgstr: 'Parlak', state: 'review', provenance: 'human', suggestion: null });
    // Fuzzy tab lost it; Bekleyen has it.
    expect(await ids('view=fuzzy')).toEqual([]);
    expect(await ids('view=waiting')).toEqual(['Light', 'Bright']);
  });

  it('Kaydet & Onayla settles it', async () => {
    const res = await post(`/api/units/${idOf('Image')}`, { msgstr: 'Görsel', approve: true });
    const { unit } = (await res.json()) as { unit: Row };
    expect(unit).toMatchObject({ state: 'ok', msgstr: 'Görsel', suggestion: null });
  });

  it('saves a plural translation', async () => {
    const res = await post(`/api/units/${idOf('%d item')}`, { msgstr: '%d madde', msgstrPlural: '%d madde', approve: true });
    const { unit } = (await res.json()) as { unit: Row };
    expect(unit).toMatchObject({ state: 'ok', msgstr: '%d madde', msgstrPlural: '%d madde' });
  });

  it('refuses to approve a translation the checks block, and keeps it in waiting', async () => {
    const res = await post(`/api/units/${idOf('%d item')}`, { msgstr: 'bir öğe', msgstrPlural: 'öğeler', approve: true });
    const body = (await res.json()) as { unit: Row; blocked?: unknown[] };
    expect(body.blocked?.length).toBeGreaterThan(0);
    expect(body.unit).toMatchObject({ state: 'review', blocked: 1 });
  });

  it('Reddet / Temizle empties the translation and returns the row to untranslated', async () => {
    const res = await post(`/api/units/${idOf('Light')}`, { msgstr: '', msgstrPlural: '' });
    const { unit } = (await res.json()) as { unit: Row };
    expect(unit).toMatchObject({ state: 'untranslated', msgstr: null, suggestion: null, provenance: null });
    expect(await ids('view=untranslated')).toEqual(['Image', 'Light']);
  });

  it('shows the three suggestion lists separately', async () => {
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin) VALUES (?, ?, ?, ?, ?, 'owner')`,
    );
    insert.run(sourceHash('Image'), 'Image', 'noun', tag, 'Resim');
    insert.run(sourceHash('Image'), 'Image', null, tag, 'Görüntü');
    db.prepare(`INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin, ignored) VALUES (?, 'Image', NULL, ?, 'Yok sayılan', 'owner', 1)`).run(sourceHash('Image'), tag);
    db.prepare(
      `INSERT INTO ai_memory (kind, key_hash, rules_hash, source_text, question, answer, model, engine)
       VALUES ('translation', 'k', 'r', 'Image', '{}', '{"t":"Fotoğraf"}', 'm1', 'claude')`,
    ).run();

    const detail = (await (await call(`/api/units/${idOf('Image')}/detail`)).json()) as {
      glossaryTerms: { translation: string; pos: string }[];
      suggestions: { translation: string }[];
      aiMemory: { translation: string; model: string; engine: string }[];
    };
    expect(detail.glossaryTerms.map((t) => t.translation)).toEqual(['Resim']);
    expect(detail.suggestions.map((s) => s.translation)).toEqual(['Görüntü']);
    expect(detail.aiMemory).toEqual([{ translation: 'Fotoğraf', translationPlural: null, model: 'm1', engine: 'claude' }]);
  });
});

describe('bulk actions on selected rows and on the whole filter', () => {
  const bulk = async (body: Record<string, unknown>) =>
    (await (await post(`/api/projects/${projectId}/bulk`, body)).json()) as Record<string, number>;

  it('approves, un-approves (text untouched) and deletes translations', async () => {
    expect(await bulk({ action: 'approve', ids: [idOf('Light')] })).toMatchObject({ changed: 1 });
    expect(row('Light')).toMatchObject({ state: 'ok', msgstr: 'Işık', suggestion: null });

    // Un-approve the whole Çevrilmiş filter: every approved row goes back to waiting.
    const result = await bulk({ action: 'unapprove', filter: 'view=translated' });
    expect(result.changed).toBe(3);
    expect(row('Save')).toMatchObject({ state: 'review', msgstr: 'Kaydet' });
    expect(row('Light')).toMatchObject({ state: 'review', msgstr: 'Işık' });
    expect(await ids('view=translated')).toEqual([]);

    const cleared = await bulk({ action: 'clear', ids: [idOf('Save'), idOf('Light')] });
    expect(cleared.changed).toBe(2);
    expect(row('Save')).toMatchObject({ state: 'untranslated', msgstr: null });
  });

  it('approves the whole filter server-side, skipping blocked rows', async () => {
    await post(`/api/units/${idOf('Image')}`, { msgstr: 'Görsel' });
    const result = await bulk({ action: 'approve', filter: 'view=waiting' });
    expect(result.changed).toBe(2); // Light and Image; Bright is fuzzy, not in Bekleyen
    expect(row('Bright')).toMatchObject({ state: 'review', suggestion: 'fuzzy' });
  });

  it('fills from the Sözlük and from the Terim Bankası as two separate actions', async () => {
    db.exec(`DELETE FROM translation_units`);
    projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/other', translateUrl: 'x' },
      catalogue([{ msgid: 'Cancel' }, { msgid: 'Delete' }]),
    );
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES ('t')`).run().lastInsertRowid);
    const insert = db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin) VALUES (?, ?, ?, ?, ?, 'owner')`,
    );
    insert.run(sourceHash('Cancel'), 'Cancel', 'verb', tag, 'Vazgeç'); // Sözlük
    insert.run(sourceHash('Delete'), 'Delete', null, tag, 'Sil'); // Terim Bankası
    const all = [idOf('Cancel'), idOf('Delete')];

    const sozluk = await bulk({ action: 'glossary', ids: all, from: 'sozluk' });
    expect(sozluk.changed).toBe(1);
    expect(row('Cancel')).toMatchObject({ msgstr: 'Vazgeç', state: 'review' });
    expect(row('Delete')).toMatchObject({ state: 'untranslated' });

    // The whole filter, resolved on the server.
    const termbank = await bulk({ action: 'glossary', filter: 'view=untranslated', from: 'termbank' });
    expect(termbank.changed).toBe(1);
    expect(row('Delete')).toMatchObject({ msgstr: 'Sil', state: 'review' });
  });

  it('rejects an unknown fill source', async () => {
    const res = await post(`/api/projects/${projectId}/bulk`, { action: 'glossary', ids: [], from: 'x' });
    expect(res.status).toBe(400);
  });
});

describe('Sözlüğe ekle', () => {
  it('adds only approved rows, with the chosen part of speech', async () => {
    await post(`/api/units/${idOf('Image')}`, { msgstr: 'Görsel', approve: true });
    const res = await post(`/api/projects/${projectId}/add-to-glossary`, {
      ids: [idOf('Image'), idOf('Light')],
      pos: 'noun',
    });
    const body = (await res.json()) as { added: number; skippedNotApproved: number };
    expect(body).toMatchObject({ added: 1, skippedNotApproved: 1 });
    expect(db.prepare(`SELECT translation, pos FROM glossary_entries WHERE source_text = 'Image'`).get()).toEqual({
      translation: 'Görsel',
      pos: 'noun',
    });
  });
});

describe('PO export, publish gate, delete', () => {
  it('exports only approved rows', async () => {
    await post(`/api/units/${idOf('Light')}`, { msgstr: 'Işık' }); // waiting, not exported
    const res = await call(`/api/projects/${projectId}/export`);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-exported')).toBe('2');
    expect(res.headers.get('x-withheld')).toBe('3');
    const parsed = parsePo(await res.text());
    expect(parsed.units.map((unit) => unit.msgid).sort()).toEqual(['%d item', 'Save']);
    expect(parsed.units.every((unit) => unit.suggestion === undefined)).toBe(true);
  });

  it('un-approving removes a row from the export', async () => {
    await post(`/api/projects/${projectId}/bulk`, { action: 'unapprove', ids: [idOf('Save')] });
    const res = await call(`/api/projects/${projectId}/export`);
    expect(res.headers.get('x-exported')).toBe('1');
  });

  it('deletes the project and its units', async () => {
    const res = await call(`/api/projects/${projectId}`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect((db.prepare(`SELECT count(*) AS n FROM projects`).get() as { n: number }).n).toBe(0);
    expect((db.prepare(`SELECT count(*) AS n FROM translation_units`).get() as { n: number }).n).toBe(0);
  });
});

describe('glossary fill never overwrites a whole tab of pending texts', () => {
  it('fills only empty rows for a filter target, and clears the suggestion marker on a picked row', async () => {
    const { openDb } = await import('../src/db/open.ts');
    const { startServer } = await import('../src/server/http.ts');
    const { importProject } = await import('../src/project/import.ts');
    const { sourceHash } = await import('../src/glossary/key.ts');
    const db = openDb(':memory:');
    const id = importProject(
      db,
      { family: 'plugin', projectPath: 'fill-guard', translateUrl: 'fg' },
      {
        headers: {},
        units: [
          { ordinal: 0, msgid: 'Save', msgstr: 'Sakla', suggestion: 'waiting' },
          { ordinal: 1, msgid: 'Save ' },
        ],
      } as never,
    );
    const tag = (db.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos, provenance)
       VALUES (?, 'Save', ?, 'Kaydet', 'owner', 'verb', 'manual')`,
    ).run(sourceHash('Save'), tag);
    const server = startServer({ db, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const bulk = (body: unknown) =>
      fetch(`${base}/api/projects/${id}/bulk`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const rows = () =>
      db.prepare(`SELECT msgid, msgstr, state, suggestion FROM translation_units WHERE project_id = ? ORDER BY ordinal`).all(id) as {
        msgid: string;
        msgstr: string | null;
        state: string;
        suggestion: string | null;
      }[];
    try {
      expect((await bulk({ action: 'glossary', from: 'sozluk', filter: 'view=all' })).status).toBe(200);
      expect(rows()[0]).toMatchObject({ msgstr: 'Sakla', suggestion: 'waiting' });
      expect(rows()[1]).toMatchObject({ msgstr: 'Kaydet ', state: 'review' });

      const picked = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ? AND ordinal = 0`).get(id) as { id: number }).id;
      expect((await bulk({ action: 'glossary', from: 'sozluk', ids: [picked] })).status).toBe(200);
      expect(rows()[0]).toMatchObject({ msgstr: 'Kaydet', suggestion: null });
    } finally {
      server.close();
      db.close();
    }
  });
});

describe('line endings a textarea cannot hold', () => {
  it('restores CRLF from the source on save, and leaves LF sources alone', async () => {
    const { restoreLineEndings, saveUnit } = await import('../src/server/review.ts');
    expect(restoreLineEndings('\r\n\t\tRead more \u00a0 ', '\n\t\tDevamını oku \u00a0 ')).toBe('\r\n\t\tDevamını oku \u00a0 ');
    expect(restoreLineEndings('a\nb', 'x\ny')).toBe('x\ny');
    expect(restoreLineEndings('a\r\nb\nc', 'x\ny')).toBe('x\ny');
    expect(restoreLineEndings('a\r\nb', 'x\r\ny')).toBe('x\r\ny');

    const { openDb } = await import('../src/db/open.ts');
    const { importProject } = await import('../src/project/import.ts');
    const db = openDb(':memory:');
    const source = '\r\n\t\tRead more \u00a0 ';
    importProject(db, { family: 'patterns', projectPath: 'patterns/core', translateUrl: 't' }, { headers: {}, units: [{ ordinal: 0, msgid: source } as never] });
    const id = (db.prepare(`SELECT id FROM translation_units`).get() as { id: number }).id;
    const result = saveUnit(db, id, { msgstr: '\n\t\tDevamını oku \u00a0 ' }, true);
    expect(result.blocked ?? []).toEqual([]);
    expect(result.unit.msgstr).toBe('\r\n\t\tDevamını oku \u00a0 ');
    expect(result.unit.state).toBe('ok');
    db.close();
  });
});

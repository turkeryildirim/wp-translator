import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { POS_VALUES } from '../src/glossary/aiPos.ts';
import { applyGlossary } from '../src/glossary/match.ts';
import { importOfficialGlossary } from '../src/glossary/officialGlossary.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import { defaultTagId } from '../src/server/sources.ts';
import { POS_OPTIONS } from '../panel/src/pos.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/** Sözlük (the owner's glossary, `pos IS NOT NULL`) through HTTP. */

let db: Db;
let server: ReturnType<typeof startServer>;
let base: string;
let tag: number;

const api = async (path: string, init?: RequestInit) => {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, body: (await res.json()) as any };
};
const send = (method: string, path: string, body: unknown) =>
  api(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const post = (path: string, body: unknown) => send('POST', path, body);
const rows = async (query = '') =>
  (await api(`/api/glossary?kind=term&limit=500&${query}`)).body.rows as any[];
const sources = async (query = '') => (await rows(query)).map((row) => row.sourceText as string);

const add = (body: Record<string, unknown>) => post('/api/glossary', { pos: 'noun', ...body });

/** A row as each insert path writes it, without going through the API. */
const insert = (
  source: string,
  translation: string,
  options: { pos?: string; provenance?: string | null; official?: boolean } = {},
): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, tag_id, translation, origin, pos, is_official, provenance)
         VALUES (?, ?, ?, ?, 'owner', ?, ?, ?)`,
      )
      .run(
        sourceHash(source),
        source,
        tag,
        translation,
        options.pos ?? 'noun',
        options.official ? 1 : 0,
        options.provenance === undefined ? 'manual' : options.provenance,
      ).lastInsertRowid,
  );

beforeAll(async () => {
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

beforeEach(() => {
  db.exec(`DELETE FROM glossary_entries; DELETE FROM system_logs;`);
  tag = defaultTagId(db);
});

describe('parts of speech', () => {
  it('has the same list on the server and in the panel dropdowns', () => {
    expect([...POS_VALUES]).toEqual(POS_OPTIONS.map((pos) => pos.value));
  });
});

describe('Sözlük listing', () => {
  it('lists only rows with a part of speech (kind=term), with provenance', async () => {
    insert('Dashboard', 'Pano', { provenance: 'wporg', official: true });
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
       VALUES ('h', 'Memory only', ?, 'Bellek', 'trusted')`,
    ).run(tag);

    const list = (await api('/api/glossary?kind=term')).body;
    expect(list.total).toBe(1);
    expect(list.rows[0]).toMatchObject({ sourceText: 'Dashboard', pos: 'noun', provenance: 'wporg', isOfficial: 1 });
  });

  it('pages and filters by part of speech', async () => {
    for (let i = 0; i < 5; i += 1) insert(`Word ${i}`, `Kelime ${i}`, { pos: i < 2 ? 'verb' : 'noun' });
    const page = (await api('/api/glossary?kind=term&limit=2&offset=2')).body;
    expect(page.total).toBe(5);
    expect(page.rows).toHaveLength(2);
    expect(await sources('pos=verb')).toEqual(['Word 0', 'Word 1']);
  });

  it('searches with fold on the source and fold_tr on the translation, by scope and case', async () => {
    insert('Install', 'Kur');
    insert('Light', 'Işık');
    insert('Human', 'İnsan');

    expect(await sources('q=INSTALL&in=source')).toEqual(['Install']);
    expect(await sources('q=ınstall&in=source')).toEqual(['Install']);
    expect(await sources('q=insan&in=translation')).toEqual(['Human']);
    expect(await sources('q=Insan&in=translation')).toEqual([]);
    expect(await sources('q=ışık&in=translation')).toEqual(['Light']);
    expect(await sources('q=isik&in=translation')).toEqual([]);
    expect(await sources('q=light&in=translation')).toEqual([]);
    expect(await sources('q=install&case=1')).toEqual([]);
    expect(await sources('q=Install&case=1')).toEqual(['Install']);
    expect(await sources('q=İnsan&in=translation&case=1')).toEqual(['Human']);
    expect(await sources('q=insan&in=translation&case=1')).toEqual([]);
  });
});

describe('provenance', () => {
  it('is written by every insert path and filterable with the four values', async () => {
    // Typed by hand.
    const manual = (await add({ sourceText: 'Cart', translation: 'Sepet' })).body;
    expect(manual.provenance).toBe('manual');

    // Copied from Terim Bankası.
    const memory = Number(
      db
        .prepare(
          `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
           VALUES (?, 'Save', ?, 'Kaydet', 'trusted')`,
        )
        .run(sourceHash('Save'), tag).lastInsertRowid,
    );
    await post('/api/glossary/copy-from-memory', { ids: [memory], pos: 'verb' });

    // Added from an approved project translation.
    const project = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: 'tt' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Open' } as TranslationUnit] } as Catalogue,
    );
    const unitId = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).get(project) as { id: number }).id;
    db.prepare(`UPDATE translation_units SET msgstr = 'Aç', state = 'ok' WHERE id = ?`).run(unitId);
    await post(`/api/projects/${project}/add-to-glossary`, { ids: [unitId], pos: 'verb' });

    // The official import.
    importOfficialGlossary(db, [{ en: 'Dashboard', tr: 'Pano', pos: 'noun', description: '' }], tag);

    expect(await sources('provenance=manual')).toEqual(['cart']);
    expect(await sources('provenance=termbank')).toEqual(['save']);
    expect(await sources('provenance=project')).toEqual(['open']);
    expect(await sources('provenance=wporg')).toEqual(['dashboard']);
    expect(await sources('')).toHaveLength(4);
    const byProvenance = Object.fromEntries((await rows()).map((row) => [row.sourceText, row.provenance]));
    expect(byProvenance).toEqual({ cart: 'manual', save: 'termbank', open: 'project', dashboard: 'wporg' });
    expect((await api('/api/glossary?kind=term&provenance=nonsense')).status).toBe(400);
  });

  it('is not changed by editing a row', async () => {
    const id = insert('Dashboard', 'Pano', { provenance: 'wporg', official: true });
    await post(`/api/glossary/${id}`, { translation: 'Gösterge paneli' });
    expect((await rows())[0]).toMatchObject({ translation: 'gösterge paneli', provenance: 'wporg' });
  });
});

describe('manual add', () => {
  it('adds source, plural, translation, plural, part of speech and note', async () => {
    const { status, body } = await add({
      sourceText: 'Checkout',
      sourcePlural: 'Checkouts',
      translation: 'Ödeme',
      translationPlural: 'Ödemeler',
      pos: 'noun',
      note: 'Sepet adımı',
    });
    expect(status).toBe(200);
    // Stored in lowercase, whatever was typed.
    expect(body).toMatchObject({
      sourceText: 'checkout',
      sourcePlural: 'checkouts',
      translation: 'ödeme',
      translationPlural: 'ödemeler',
      pos: 'noun',
      note: 'Sepet adımı',
      provenance: 'manual',
    });
    expect(await sources()).toEqual(['checkout']);
  });

  it('keeps the plural rule: both halves or neither', async () => {
    expect((await add({ sourceText: 'Item', sourcePlural: 'Items', translation: 'Öğe' })).status).toBe(400);
    expect((await add({ sourceText: 'Item', translation: 'Öğe', translationPlural: 'Öğeler' })).status).toBe(400);
    expect((await add({ sourceText: '', translation: 'x' })).status).toBe(400);
    expect((await add({ sourceText: 'a', translation: '' })).status).toBe(400);
    expect((await add({ sourceText: 'a', translation: 'b', pos: 'gerund' })).status).toBe(400);
    expect(await sources()).toEqual([]);
  });

  it('refuses a duplicate (same source and translation, whatever the casing or part of speech)', async () => {
    await add({ sourceText: 'Cart', translation: 'Sepet' });
    expect((await add({ sourceText: 'Cart', translation: 'Sepet' })).status).toBe(400);
    expect((await add({ sourceText: 'CART', translation: 'sepet', pos: 'verb' })).status).toBe(400);
    expect((await add({ sourceText: 'Cart', translation: 'Araba' })).status).toBe(200);
  });
});

describe('edit', () => {
  it('changes source, plurals, translation, part of speech and note and keeps matching working', async () => {
    const id = (await add({ sourceText: 'Chekout', translation: 'Ödeme' })).body.id;

    const { status, body } = await post(`/api/glossary/${id}`, {
      sourceText: 'Checkout',
      sourcePlural: 'Checkouts',
      translation: 'Ödeme',
      translationPlural: 'Ödemeler',
      pos: 'verb',
      note: 'düzeltildi',
    });
    expect(status).toBe(200);
    expect(body.entry).toMatchObject({
      sourceText: 'checkout',
      sourcePlural: 'checkouts',
      translationPlural: 'ödemeler',
      pos: 'verb',
      note: 'düzeltildi',
    });

    // The key follows the edit: a project string now matches the new wording only.
    const project = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/x', translateUrl: 'edit' },
      {
        headers: {},
        units: [{ ordinal: 0, msgid: 'Checkout', msgidPlural: 'Checkouts' } as TranslationUnit,
          { ordinal: 1, msgid: 'Chekout' } as TranslationUnit],
      } as Catalogue,
    );
    setProjectTags(db, project, []);
    expect(applyGlossary(db, project)).toMatchObject({ filled: 1, unmatched: 1 });
    const filled = db.prepare(`SELECT msgstr, msgstr_plural AS plural FROM translation_units WHERE msgid = 'Checkout'`).get();
    expect(filled).toEqual({ msgstr: 'Ödeme', plural: 'Ödemeler' });
  });

  it('keeps the rule that a plural source needs a plural translation (and the reverse)', async () => {
    const id = (await add({ sourceText: 'Item', translation: 'Öğe' })).body.id;
    expect((await post(`/api/glossary/${id}`, { translation: 'Öğe', sourcePlural: 'Items' })).status).toBe(400);
    expect((await post(`/api/glossary/${id}`, { translation: 'Öğe', translationPlural: 'Öğeler' })).status).toBe(400);
    expect((await post(`/api/glossary/${id}`, { translation: '' })).status).toBe(400);
    expect((await post(`/api/glossary/${id}`, { translation: 'Öğe', sourceText: '  ' })).status).toBe(400);
    expect((await post(`/api/glossary/${id}`, { translation: 'Öğe', pos: 'gerund' })).status).toBe(400);
    const ok = await post(`/api/glossary/${id}`, {
      translation: 'Öğe', sourcePlural: 'Items', translationPlural: 'Öğeler',
    });
    expect(ok.status).toBe(200);
    // Removing both halves again is allowed.
    const cleared = await post(`/api/glossary/${id}`, { translation: 'Öğe', sourcePlural: '', translationPlural: '' });
    expect(cleared.body.entry).toMatchObject({ sourcePlural: null, translationPlural: null });
  });

  it('refuses a change that collides with an existing row, and a missing row is a 404', async () => {
    await add({ sourceText: 'Cart', translation: 'Sepet' });
    const other = (await add({ sourceText: 'Cart', translation: 'Araba' })).body.id;
    const clash = await post(`/api/glossary/${other}`, { translation: 'Sepet' });
    expect(clash.status).toBe(400);
    expect(clash.body.error).toMatch(/zaten var/);
    expect((await post('/api/glossary/999999', { translation: 'x' })).status).toBe(404);
  });

  it('does not protect official rows from edits (they were never protected); provenance still says wporg', async () => {
    const id = insert('Dashboard', 'Pano', { provenance: 'wporg', official: true });
    expect((await post(`/api/glossary/${id}`, { translation: 'Panel', pos: 'noun' })).status).toBe(200);
  });
});

describe('delete', () => {
  it('deletes one row', async () => {
    const id = (await add({ sourceText: 'Cart', translation: 'Sepet' })).body.id;
    expect((await api(`/api/glossary/${id}`, { method: 'DELETE' })).body).toEqual({ removed: id });
    expect(await sources()).toEqual([]);
    expect((await api(`/api/glossary/${id}`, { method: 'DELETE' })).status).toBe(404);
  });

  it('bulk-deletes picked ids but never Terim Bankası rows', async () => {
    const a = insert('A', 'a');
    const b = insert('B', 'b');
    insert('C', 'c');
    const memory = Number(
      db
        .prepare(
          `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin)
           VALUES ('m', 'Mem', ?, 'x', 'trusted')`,
        )
        .run(tag).lastInsertRowid,
    );
    const { body } = await post('/api/glossary/bulk-delete', { ids: [a, b, memory] });
    expect(body.removed).toBe(2);
    expect(await sources()).toEqual(['C']);
    expect(db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE id = ?`).get(memory)).toEqual({ n: 1 });
  });
});

describe('bulk actions on the whole filter (select all by filter)', () => {
  beforeEach(() => {
    for (let i = 0; i < 7; i += 1) insert(`Item ${i}`, `Öğe ${i}`);
    insert('Other', 'Başka', { provenance: 'wporg', official: true });
  });

  it('deletes everything a filter selects, beyond the loaded page', async () => {
    const page = (await api('/api/glossary?kind=term&q=item&limit=2')).body;
    expect(page.total).toBe(7);
    const { body } = await post('/api/glossary/bulk-delete', { filter: 'kind=term&q=item&limit=2&offset=2' });
    expect(body.removed).toBe(7);
    expect(await sources()).toEqual(['Other']);
  });

  it('applies the provenance filter to a bulk delete', async () => {
    const { body } = await post('/api/glossary/bulk-delete', { filter: 'provenance=wporg' });
    expect(body.removed).toBe(1);
    expect(await sources('')).toHaveLength(7);
  });

  it('changes the part of speech of picked ids and of a whole filter', async () => {
    const ids = (await rows('q=item')).slice(0, 2).map((row) => row.id);
    expect((await post('/api/glossary/set-pos', { ids, pos: 'verb' })).body).toEqual({ changed: 2, skipped: 0 });
    expect(await sources('pos=verb')).toHaveLength(2);

    const whole = await post('/api/glossary/set-pos', { filter: 'q=item', pos: 'adjective' });
    expect(whole.body).toEqual({ changed: 7, skipped: 0 });
    expect(await sources('pos=adjective')).toHaveLength(7);
    expect(await sources('pos=noun')).toEqual(['Other']);
  });

  it('validates the part of speech', async () => {
    const noun = (await rows('q=Item 0&pos=noun'))[0].id;
    expect((await post('/api/glossary/set-pos', { ids: [noun], pos: 'verb' })).body).toEqual({ changed: 1, skipped: 0 });
    expect((await post('/api/glossary/set-pos', { ids: [noun], pos: 'gerund' })).status).toBe(400);
    expect((await post('/api/glossary/set-pos', { ids: [noun] })).status).toBe(400);
  });
});

describe('panel shape', () => {
  const read = (name: string) => readFileSync(fileURLToPath(new URL(`../panel/src/${name}`, import.meta.url)), 'utf-8');
  const file = read('GlossaryBrowser.vue');
  const view = file.split('<template>').slice(1).join('<template>');

  it('shows no tag controls and does not ask for a tag', () => {
    expect(view).not.toMatch(/Etiket|tagId|listTags/);
    expect(file).not.toMatch(/listTags|params\.tag/);
  });

  it('filters and displays provenance (menşe) and edits every field in the detail', () => {
    expect(view).toContain('data-testid="provenance-filter"');
    expect(view).toContain('data-testid="provenance-badge"');
    expect(view).toContain('data-testid="inspector-provenance"');
    expect(file).toContain('params.provenance = provenanceFilter.value');
    for (const field of ['draft-source', 'draft-source-plural', 'draft-translation', 'draft-translation-plural', 'draft-pos']) {
      expect(view).toContain(`data-testid="${field}"`);
    }
    expect(view).toContain('@click="save"');
    expect(view).toContain('@click="removeRow(selected)"');
    expect(file).toContain('draftSource.value,');
  });

  it('offers bulk delete and bulk part of speech on the selection or the whole filter', () => {
    expect(view).toContain('data-testid="bulk-set-pos"');
    expect(view).toContain('@click="bulkChangePos"');
    expect(view).toContain('@click="bulkDelete"');
    expect(file).toContain('setEntriesPos(target(), bulkPos.value)');
    expect(file).toContain('bulkDeleteEntries(target())');
    expect(file).toContain('{ filter: glossaryFilter(applied.value) }');
    expect(view).toContain('@click="selection.selectWhole()"');
    expect(view).toContain('selection.togglePage()');
  });

  it('writes the add form through createEntry with the plural rule', () => {
    expect(view).toContain('data-testid="submit-add"');
    expect(file).toContain('await createEntry({');
    expect(file).toContain('Boolean(fresh.value.sourcePlural.trim()) === Boolean(fresh.value.translationPlural.trim())');
  });

  it('draws the invisible-character Legend and Reveal symbols on both screens', () => {
    for (const name of ['GlossaryBrowser.vue', 'TranslationMemoryBrowser.vue']) {
      const text = read(name);
      expect(text).toContain('<Legend />');
      expect(text).toContain('<Reveal v-if="revealSpaces" :value="row.sourceText" />');
      expect(text).toContain('<Reveal v-if="revealSpaces" :value="row.translation" />');
      expect(text).toContain('<Pager');
    }
  });
});

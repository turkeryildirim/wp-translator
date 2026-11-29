import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { openDb, type Db } from '../src/db/open.ts';
import { updateAiAgent } from '../src/db/aiSettings.ts';
import { startServer } from '../src/server/http.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { defaultTagId } from '../src/server/sources.ts';
import { prepare } from '../src/glossary/sync.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

/**
 * Terim Bankası (trusted-project store, `pos IS NULL`) through HTTP: listing,
 * search, ignore, detail, and the copy into Sözlük.
 */

let db: Db;
let server: ReturnType<typeof startServer>;
let base: string;
let directory: string;
let wp: number;
let woo: number;
let sourceA: number;
let sourceB: number;

const api = async (path: string, init?: RequestInit) => {
  const res = await fetch(`${base}${path}`, init);
  return { status: res.status, body: (await res.json()) as any };
};
const post = (path: string, body: unknown) =>
  api(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
const list = async (query = '') => (await api(`/api/glossary?kind=memory&limit=500&${query}`)).body as {
  rows: any[];
  total: number;
};
const sources = async (query = '') => (await list(query)).rows.map((row) => row.sourceText as string);

let entries: Record<string, number>;

/** Adds a trusted-store row linked to the given trusted sources. */
const add = (
  source: string,
  translation: string,
  options: { tag?: number; linked?: number[]; plural?: string; translationPlural?: string } = {},
): number => {
  const id = Number(
    db
      .prepare(
        `INSERT INTO glossary_entries
           (source_hash, source_text, source_plural, tag_id, translation, translation_plural, origin)
         VALUES (?, ?, ?, ?, ?, ?, 'trusted')`,
      )
      .run(
        sourceHash(source, options.plural),
        source,
        options.plural ?? null,
        options.tag ?? wp,
        translation,
        options.translationPlural ?? null,
      ).lastInsertRowid,
  );
  for (const linked of options.linked ?? [sourceA]) {
    db.prepare(`INSERT INTO glossary_entry_sources VALUES (?, ?, ?, 1)`).run(id, linked, translation);
  }
  return id;
};

/** A stand-in AI CLI: prints the given text and ignores its arguments. */
const fakeCli = (name: string, output: string): string => {
  const path = join(directory, name);
  writeFileSync(path, `#!/bin/sh\ncat <<'__EOF__'\n${output}\n__EOF__\n`);
  chmodSync(path, 0o755);
  return path;
};

const sozlukRows = () =>
  db
    .prepare(
      `SELECT source_text AS source, translation, pos, provenance FROM glossary_entries
        WHERE pos IS NOT NULL ORDER BY id`,
    )
    .all() as { source: string; translation: string; pos: string; provenance: string }[];

beforeAll(async () => {
  directory = mkdtempSync(join(tmpdir(), 'wp-translator-spec-termbank-'));
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
  rmSync(directory, { recursive: true, force: true });
});

beforeEach(() => {
  db.exec(`DELETE FROM glossary_entries; DELETE FROM trusted_sources; DELETE FROM system_logs;`);
  wp = defaultTagId(db);
  woo =
    (db.prepare(`SELECT id FROM tags WHERE name = 'woo'`).get() as { id: number } | undefined)?.id ??
    Number(db.prepare(`INSERT INTO tags (name) VALUES ('woo')`).run().lastInsertRowid);
  const source = (path: string) =>
    Number(
      db
        .prepare(`INSERT INTO trusted_sources (translate_url, project_path, family, rank) VALUES (?, ?, 'plugin', 1)`)
        .run(`https://translate.wordpress.org/projects/${path}/tr/default/`, path).lastInsertRowid,
    );
  sourceA = source('wp-plugins/a');
  sourceB = source('wp-plugins/b');
  entries = {};
});

describe('Terim Bankası listing', () => {
  it('lists only trusted-store rows (kind=memory) with the columns the screen shows', async () => {
    add('Save', 'Kaydet', { linked: [sourceA, sourceB] });
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos, is_official)
       VALUES ('h', 'Dashboard', ?, 'Pano', 'owner', 'noun', 1)`,
    ).run(wp);

    const { rows, total } = await list();
    expect(total).toBe(1);
    expect(rows[0]).toMatchObject({
      sourceText: 'Save',
      translation: 'Kaydet',
      tag: expect.any(String),
      sources: 2,
      ignored: 0,
      pos: null,
      provenance: null,
    });
  });

  it('pages the result and reports the full total', async () => {
    for (let i = 0; i < 5; i += 1) add(`Item ${i}`, `Öğe ${i}`);
    const page = (await api('/api/glossary?kind=memory&limit=2&offset=2')).body;
    expect(page.total).toBe(5);
    expect(page.rows.map((row: any) => row.sourceText)).toEqual(['Item 2', 'Item 3']);
  });

  it('shows the trusted sources that contain an entry in its detail', async () => {
    const id = add('Save', 'Kaydet', { linked: [sourceA, sourceB] });
    const { body } = await api(`/api/glossary/${id}`);
    expect(body.sources.map((source: any) => source.projectPath).sort()).toEqual([
      'wp-plugins/a',
      'wp-plugins/b',
    ]);
  });
});

describe('Terim Bankası search', () => {
  beforeEach(() => {
    add('Install', 'Kur');
    add('INSTALL NOW', 'Şimdi kur');
    add('Light', 'Işık');
    add('Human', 'İnsan');
    add('Status', 'ısı');
  });

  it('folds the English source with fold (I, İ, ı, i are one) and ignores case by default', async () => {
    expect(await sources('q=install&in=source')).toEqual(['INSTALL NOW', 'Install']);
    expect(await sources('q=ıNSTALL&in=source')).toEqual(['INSTALL NOW', 'Install']);
    expect(await sources('q=İNSTALL&in=source')).toEqual(['INSTALL NOW', 'Install']);
  });

  it('folds the Turkish translation with fold_tr (İ pairs with i, I with ı)', async () => {
    expect(await sources('q=insan&in=translation')).toEqual(['Human']);
    expect(await sources('q=İNSAN&in=translation')).toEqual(['Human']);
    // "Insan" would be "ınsan" in Turkish: it is not "İnsan".
    expect(await sources('q=Insan&in=translation')).toEqual([]);
    expect(await sources('q=ışık&in=translation')).toEqual(['Light']);
    expect(await sources('q=IŞIK&in=translation')).toEqual(['Light']);
    expect(await sources('q=isik&in=translation')).toEqual([]);
  });

  it('searches both columns by default and narrows by scope', async () => {
    expect(await sources('q=kur')).toEqual(['INSTALL NOW', 'Install']);
    expect(await sources('q=kur&in=source')).toEqual([]);
    expect(await sources('q=light&in=translation')).toEqual([]);
    expect(await sources('q=light')).toEqual(['Light']);
  });

  it('compares bytes exactly when the case toggle is on', async () => {
    expect(await sources('q=Install&in=source&case=1')).toEqual(['Install']);
    expect(await sources('q=install&in=source&case=1')).toEqual([]);
    expect(await sources('q=İnsan&in=translation&case=1')).toEqual(['Human']);
    expect(await sources('q=insan&in=translation&case=1')).toEqual([]);
  });

  it('treats % and _ as text, not patterns', async () => {
    add('100% done', '%100 tamam');
    expect(await sources('q=%25')).toEqual(['100% done']);
  });

  it('combines text, scope, tag and case as filters', async () => {
    add('Install', 'Kurulum', { tag: woo });
    expect(await sources(`q=install&in=source&tag=${woo}`)).toEqual(['Install']);
    expect(await sources(`q=install&in=source&tag=${wp}`)).toEqual(['INSTALL NOW', 'Install']);
    expect(await sources(`q=Install&in=source&tag=${wp}&case=1`)).toEqual(['Install']);
  });
});

describe('Terim Bankası tag and conflicting filters', () => {
  it('filters by tag', async () => {
    add('Cart', 'Sepet', { tag: woo });
    add('Save', 'Kaydet', { tag: wp });
    expect(await sources(`tag=${woo}`)).toEqual(['Cart']);
    expect(await sources(`tag=${wp}`)).toEqual(['Save']);
  });

  it('lists only strings that trusted projects translate differently (contested=1)', async () => {
    add('Post', 'Gönderi', { linked: [sourceA] });
    add('Post', 'Yazı', { linked: [sourceB] });
    add('Save', 'Kaydet', { linked: [sourceA, sourceB] });
    expect(await sources('contested=1')).toEqual(['Post', 'Post']);
    expect(await sources('')).toHaveLength(3);
  });
});

describe('ignore and un-ignore', () => {
  it('ignores and un-ignores a single row; it stays listed and filterable', async () => {
    const id = add('Save', 'Kaydet');
    add('Open', 'Aç');

    expect(await post('/api/glossary/ignore', { ids: [id], ignored: true })).toMatchObject({
      status: 200,
      body: { changed: 1 },
    });
    expect((await list()).rows.find((row) => row.id === id).ignored).toBe(1);
    expect(await sources('ignored=1')).toEqual(['Save']);
    expect(await sources('ignored=0')).toEqual(['Open']);
    expect(await sources('')).toEqual(['Open', 'Save']);

    // Repeating it changes nothing; un-ignoring brings it back.
    expect((await post('/api/glossary/ignore', { ids: [id], ignored: true })).body.changed).toBe(0);
    expect((await post('/api/glossary/ignore', { ids: [id], ignored: false })).body.changed).toBe(1);
    expect(await sources('ignored=1')).toEqual([]);
  });

  it('ignores a bulk selection of ids', async () => {
    const ids = [add('A one', 'a1'), add('A two', 'a2'), add('A three', 'a3')];
    const { body } = await post('/api/glossary/ignore', { ids: ids.slice(0, 2), ignored: true });
    expect(body.changed).toBe(2);
    expect(await sources('ignored=1')).toEqual(['A one', 'A two']);
  });

  it('ignores and un-ignores everything a filter selects, beyond the loaded page', async () => {
    for (let i = 0; i < 7; i += 1) add(`Item ${i}`, `Öğe ${i}`);
    add('Other', 'Başka');

    const page = (await api('/api/glossary?kind=memory&q=item&ignored=0&limit=2')).body;
    expect(page.total).toBe(7);
    expect(page.rows).toHaveLength(2);

    const done = await post('/api/glossary/ignore', { filter: 'kind=memory&q=item&ignored=0&limit=2', ignored: true });
    expect(done.body.changed).toBe(7);
    expect(await sources('ignored=0')).toEqual(['Other']);

    const back = await post('/api/glossary/ignore', { filter: 'q=item&ignored=1', ignored: false });
    expect(back.body.changed).toBe(7);
    expect(await sources('ignored=1')).toEqual([]);
  });

  it('never ignores Sözlük rows and refuses a request without a boolean', async () => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos)
       VALUES ('h', 'Term', ?, 'Terim', 'owner', 'noun')`,
    ).run(wp);
    const id = (db.prepare(`SELECT id FROM glossary_entries`).get() as { id: number }).id;
    expect((await post('/api/glossary/ignore', { ids: [id], ignored: true })).body.changed).toBe(0);
    expect((await post('/api/glossary/ignore', { ids: [id] })).status).toBe(400);
    expect((await post('/api/glossary/ignore', { ids: 'x', ignored: true })).status).toBe(400);
  });

  it('keeps the flag when a re-sync meets the same row again', () => {
    const id = add('Save', 'Kaydet');
    db.prepare(`UPDATE glossary_entries SET ignored = 1 WHERE id = ?`).run(id);

    const again = prepare(db).insertEntry.run({
      hash: sourceHash('Save'),
      text: 'Save',
      plural: null,
      tagId: wp,
      translation: 'Kaydet',
      translationPlural: null,
    });
    expect(again.changes).toBe(0);
    expect((db.prepare(`SELECT ignored FROM glossary_entries WHERE id = ?`).get(id) as { ignored: number }).ignored).toBe(1);
  });

  it('keeps an ignored row out of filling through the project route, and back in once switched on', async () => {
    const id = add('Save', 'Kaydet');
    const project = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/demo', translateUrl: 't1' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Save' } as TranslationUnit] } as Catalogue,
    );
    setProjectTags(db, project, [wp]);
    await post('/api/glossary/ignore', { ids: [id], ignored: true });

    const unitId = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ?`).get(project) as { id: number }).id;
    const miss = await post(`/api/projects/${project}/bulk`, { action: 'glossary', ids: [unitId], from: 'termbank' });
    expect(miss.status).toBe(200);
    const state = () =>
      (db.prepare(`SELECT state FROM translation_units WHERE project_id = ?`).get(project) as { state: string }).state;
    expect(state()).toBe('untranslated');

    await post('/api/glossary/ignore', { ids: [id], ignored: false });
    await post(`/api/projects/${project}/bulk`, { action: 'glossary', ids: [unitId], from: 'termbank' });
    expect(state()).toBe('review');
  });
});

describe('Terim Bankası is read-only', () => {
  it('cannot delete a trusted row, singly or in bulk', async () => {
    const id = add('Save', 'Kaydet');
    expect((await api(`/api/glossary/${id}`, { method: 'DELETE' })).status).toBe(400);
    expect((await post('/api/glossary/bulk-delete', { ids: [id] })).body.removed).toBe(0);
    expect((await post('/api/glossary/bulk-delete', { filter: 'kind=memory' })).body.removed).toBe(0);
    expect(await sources()).toEqual(['Save']);
  });

  it('exposes no edit or delete control on the screen', () => {
    const file = readFileSync(fileURLToPath(new URL('../panel/src/TranslationMemoryBrowser.vue', import.meta.url)), 'utf-8');
    const view = file.split('<template>').slice(1).join('<template>');
    const code = file.split('<template>')[0]!;
    expect(code).not.toMatch(/updateEntry|deleteEntry|bulkDeleteEntries|createEntry/);
    expect(view).not.toMatch(/<textarea|Kaydet \(|Sil\b|🗑/);
    // What it does offer, and wired to the api functions.
    expect(view).toContain('@click="setIgnored({ ids: [row.id] }');
    expect(view).toContain('@click="ignoreBulk(true)"');
    expect(view).toContain('@click="ignoreBulk(false)"');
    expect(code).toContain('setEntriesIgnored(');
    expect(view).toContain('data-testid="ignored-filter"');
    expect(view).toContain('class="origin-tag ignored"');
    expect(view).toContain("'is-ignored': row.ignored === 1");
  });
});

describe('select all by filter (server-side)', () => {
  it('offers the whole filter after the page and sends the filter, not an id list', () => {
    const file = readFileSync(fileURLToPath(new URL('../panel/src/TranslationMemoryBrowser.vue', import.meta.url)), 'utf-8');
    const view = file.split('<template>').slice(1).join('<template>');
    expect(view).toContain('selection.togglePage()');
    expect(view).toContain('Filtredeki {{ total.toLocaleString(\'tr\') }} kaydın tümünü seç');
    expect(view).toContain('@click="selection.selectWhole()"');
    expect(file).toContain('{ filter: glossaryFilter(applied.value) }');
    const selection = readFileSync(fileURLToPath(new URL('../panel/src/selection.ts', import.meta.url)), 'utf-8');
    expect(selection).toContain('total.value > rows.value.length');
  });

  it('copies everything a filter selects into Sözlük', async () => {
    for (let i = 0; i < 6; i += 1) add(`Item ${i}`, `Öğe ${i}`);
    add('Other', 'Başka');
    const { body } = await post('/api/glossary/copy-from-memory', { filter: 'kind=memory&q=item', pos: 'noun' });
    expect(body.added).toBe(6);
    expect(sozlukRows()).toHaveLength(6);
  });
});

describe('Sözlüğe Ekle (copy into Sözlük)', () => {
  it('copies one row with a fixed part of speech and records provenance termbank', async () => {
    const id = add('Save', 'Kaydet');
    const { status, body } = await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'verb' });
    expect(status).toBe(200);
    expect(body).toMatchObject({ added: 1, skipped: 0 });
    expect(sozlukRows()).toEqual([{ source: 'Save', translation: 'Kaydet', pos: 'verb', provenance: 'termbank' }]);
    // The Terim Bankası row itself is untouched.
    expect(await sources()).toEqual(['Save']);
    // …and the new row shows up in the Sözlük listing with its provenance.
    const term = (await api('/api/glossary?kind=term')).body.rows[0];
    expect(term).toMatchObject({ provenance: 'termbank', pos: 'verb' });
  });

  it('copies a bulk selection and skips what Sözlük already has', async () => {
    const a = add('Save', 'Kaydet');
    const b = add('Open', 'Aç');
    await post('/api/glossary/copy-from-memory', { ids: [a], pos: 'verb' });
    const { body } = await post('/api/glossary/copy-from-memory', { ids: [a, b], pos: 'verb' });
    expect(body).toMatchObject({ added: 1, skipped: 1 });
  });

  it('uses the rule-based heuristic for "auto", and says so by naming it, not AI', async () => {
    const ids = [add('Save', 'Kaydet'), add('Dashboard', 'Pano'), add('URL', 'URL'), add('Fetch', 'Getirmek')];
    const { body } = await post('/api/glossary/copy-from-memory', { ids, pos: 'auto' });
    expect(Object.fromEntries(body.entries.map((e: any) => [e.sourceText, e.pos]))).toEqual({
      Save: 'verb',
      Dashboard: 'noun',
      URL: 'abbreviation',
      Fetch: 'verb',
    });
    const view = readFileSync(fileURLToPath(new URL('../panel/src/TranslationMemoryBrowser.vue', import.meta.url)), 'utf-8');
    expect(view).toContain('Otomatik (kural tabanlı)');
    expect(view).toContain('AI karar versin');
  });

  it('refuses an unknown part of speech', async () => {
    const id = add('Save', 'Kaydet');
    expect((await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'gerund' })).status).toBe(400);
    expect(sozlukRows()).toEqual([]);
  });

  describe('AI decides (stub CLI)', () => {
    it('writes the rows with the model’s parts of speech', async () => {
      const ids = [add('Save', 'Kaydet'), add('Dashboard', 'Pano')];
      updateAiAgent(db, 'claude', { command: fakeCli('ok.sh', '[{"i":1,"pos":"noun"},{"i":0,"pos":"verb"}]') });

      const { status, body } = await post('/api/glossary/copy-from-memory', { ids, pos: 'ai', engine: 'claude' });
      expect(status).toBe(200);
      expect(body.added).toBe(2);
      expect(sozlukRows()).toEqual([
        { source: 'Save', translation: 'Kaydet', pos: 'verb', provenance: 'termbank' },
        { source: 'Dashboard', translation: 'Pano', pos: 'noun', provenance: 'termbank' },
      ]);
    });

    it('sends the pair, the allowed list, NO_TOOLS and the global style guide', async () => {
      const id = add('Save', 'Kaydet');
      if (db.prepare(`UPDATE style_rules SET body = 'Resmi dil kullan.' WHERE tag_id IS NULL`).run().changes === 0) {
        db.prepare(`INSERT INTO style_rules (tag_id, body) VALUES (NULL, 'Resmi dil kullan.')`).run();
      }
      // The stub echoes its arguments into the answer file, so the prompt can be read back.
      const log = join(directory, 'args.txt');
      const path = join(directory, 'echo.sh');
      writeFileSync(path, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > '${log}'\nprintf '[{"i":0,"pos":"verb"}]'\n`);
      chmodSync(path, 0o755);
      updateAiAgent(db, 'claude', { command: path });

      await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'ai', engine: 'claude' });
      const seen = readFileSync(log, 'utf-8');
      expect(seen).toContain('Hiçbir araç'); // NO_TOOLS
      expect(seen).toContain('Resmi dil kullan.');
      expect(seen).toContain('"s":"Save"');
      expect(seen).toContain('"t":"Kaydet"');
      expect(seen).toContain('noun, verb, adjective, adverb, pronoun, preposition, expression, abbreviation');
    });

    it('uses the only enabled tool without being told which', async () => {
      const id = add('Save', 'Kaydet');
      for (const agent of ['codex', 'opencode', 'agy']) updateAiAgent(db, agent, { enabled: false });
      updateAiAgent(db, 'claude', { enabled: true, command: fakeCli('only.sh', '[{"i":0,"pos":"verb"}]') });
      try {
        const { status } = await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'ai' });
        expect(status).toBe(200);
        expect(sozlukRows()[0]!.pos).toBe('verb');
      } finally {
        for (const agent of ['codex', 'opencode', 'agy']) updateAiAgent(db, agent, { enabled: true });
      }
    });

    it('fails when several tools are enabled and none is named, writing nothing', async () => {
      const id = add('Save', 'Kaydet');
      const { status, body } = await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'ai' });
      expect(status).toBe(400);
      expect(body.error).toMatch(/hangisinin/);
      expect(sozlukRows()).toEqual([]);
    });

    it.each([
      ['an invalid part of speech', '[{"i":0,"pos":"gerund"}]'],
      ['a missing answer', '[{"i":0,"pos":"verb"}]'],
      ['a mis-numbered answer', '[{"i":5,"pos":"verb"},{"i":6,"pos":"noun"}]'],
      ['a repeated number', '[{"i":0,"pos":"verb"},{"i":0,"pos":"noun"}]'],
      ['no JSON at all', 'sorry, I cannot help'],
    ])('fails with a Turkish error, logs it and writes nothing on %s', async (_name, output) => {
      const ids = [add('Save', 'Kaydet'), add('Dashboard', 'Pano')];
      updateAiAgent(db, 'claude', { command: fakeCli('bad.sh', output) });

      const { status, body } = await post('/api/glossary/copy-from-memory', { ids, pos: 'ai', engine: 'claude' });
      expect(status).toBe(400);
      expect(body.error).toMatch(/Kelime türü yapay zekâ ile belirlenemedi/);
      expect(body.error).toMatch(/Hiçbir girdi eklenmedi/);
      expect(sozlukRows()).toEqual([]);

      const logged = db.prepare(`SELECT level, category, message FROM system_logs WHERE category = 'glossary'`).all();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ level: 'error', category: 'glossary' });
    });

    it('fails, logs and writes nothing when the tool cannot be started — no heuristic fallback', async () => {
      const id = add('Save', 'Kaydet');
      updateAiAgent(db, 'claude', { command: join(directory, 'does-not-exist') });

      const { status, body } = await post('/api/glossary/copy-from-memory', { ids: [id], pos: 'ai', engine: 'claude' });
      expect(status).toBe(400);
      expect(body.error).toMatch(/belirlenemedi/);
      expect(sozlukRows()).toEqual([]);
      expect(db.prepare(`SELECT count(*) AS n FROM system_logs WHERE category = 'glossary' AND level = 'error'`).get()).toEqual({ n: 1 });
    });
  });

  it('shows a tool picker only with several tools, uses the single one silently, and disables AI with none', () => {
    const file = readFileSync(fileURLToPath(new URL('../panel/src/TranslationMemoryBrowser.vue', import.meta.url)), 'utf-8');
    expect(file).toContain('enabledAgents');
    expect(file).toContain('agents.value.length > 1');
    expect(file).toContain('agents.value.length > 0');
    expect(file).toContain(':disabled="!aiAvailable"');
    expect(file).toContain("copyMemoryToTerms(what, pos, pos === 'ai' ? aiOptions() : undefined)");
  });
});

describe('Terim Bankası table order', () => {
  beforeEach(() => {
    add('Banana', 'Muz', { linked: [sourceA, sourceB], tag: woo });
    add('Apple', 'Elma', { linked: [sourceA] });
    add('Cherry', 'Kiraz', { linked: [sourceA, sourceB] });
  });

  it('lists by source text unless a column is chosen', async () => {
    expect(await sources()).toEqual(['Apple', 'Banana', 'Cherry']);
  });

  it('sorts by the number of trusted sources, either way, source text breaking ties', async () => {
    expect(await sources('sort=sources&dir=desc')).toEqual(['Banana', 'Cherry', 'Apple']);
    expect(await sources('sort=sources&dir=asc')).toEqual(['Apple', 'Banana', 'Cherry']);
  });

  it('sorts by tag name, either way, and pages in that order', async () => {
    const wpName = (db.prepare('SELECT name FROM tags WHERE id = ?').get(wp) as { name: string }).name;
    const wooFirst = 'woo' < wpName;
    const asc = wooFirst ? ['Banana', 'Apple', 'Cherry'] : ['Apple', 'Cherry', 'Banana'];
    expect(await sources('sort=tag')).toEqual(asc);
    expect(await sources('sort=tag&dir=desc')).toEqual(wooFirst ? ['Apple', 'Cherry', 'Banana'] : ['Banana', 'Apple', 'Cherry']);
    const second = (await api('/api/glossary?kind=memory&sort=tag&limit=1&offset=1')).body.rows[0].sourceText;
    expect(second).toBe(asc[1]);
  });

  it('answers 400 for an unknown sort or direction', async () => {
    expect((await api('/api/glossary?kind=memory&sort=id')).status).toBe(400);
    expect((await api('/api/glossary?kind=memory&sort=tag&dir=up')).status).toBe(400);
  });
});

import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import {
  createProgress,
  runMultiReplace,
  type MultiReplaceProgress,
} from '../src/server/multiReplace.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: Db;
let A: number;
let B: number;
let C: number;
const ids: Record<string, number> = {};

const post = async (path: string, body: unknown): Promise<Record<string, any>> =>
  (await (await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })).json()) as Record<string, any>;

const search = (body: Record<string, unknown>) => post('/api/multi-replace/search', body);

/** Starts a replace over HTTP and polls its progress to the end; returns every snapshot. */
async function replace(body: Record<string, unknown>): Promise<MultiReplaceProgress[]> {
  const started = await post('/api/multi-replace/execute', body);
  expect(started.job, JSON.stringify(started)).toMatch(/^[0-9a-f-]{36}$/);
  const snapshots: MultiReplaceProgress[] = [];
  for (let i = 0; i < 200; i++) {
    const res = await fetch(`${base}/api/multi-replace/progress/${started.job}`);
    expect(res.status).toBe(200);
    const snapshot = (await res.json()) as MultiReplaceProgress;
    snapshots.push(snapshot);
    if (snapshot.state !== 'running') break;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  expect(snapshots.at(-1)!.state).not.toBe('running');
  return snapshots;
}

const row = (key: string) =>
  db
    .prepare(
      `SELECT msgstr, msgstr_plural AS msgstrPlural, state, provenance, blocked FROM translation_units WHERE id = ?`,
    )
    .get(ids[key]!) as { msgstr: string | null; msgstrPlural: string | null; state: string; provenance: string | null; blocked: number };

function seed(): void {
  db.exec(`DELETE FROM translation_units; DELETE FROM projects; DELETE FROM system_logs;`);
  const project = db.prepare(
    `INSERT INTO projects (family, project_path, translate_url, slug, name) VALUES ('plugin', ?, 'https://t/' || ?, ?, ?)`,
  );
  A = Number(project.run('wp-plugins/alfa', 'alfa', 'alfa', 'Alfa').lastInsertRowid);
  B = Number(project.run('wp-plugins/beta', 'beta', 'beta', 'Beta').lastInsertRowid);
  C = Number(project.run('wp-plugins/gamma', 'gamma', 'gamma', 'Gamma').lastInsertRowid);
  let n = 0;
  const unit = (key: string, projectId: number, msgid: string, msgstr: string, plural?: [string, string]) => {
    n += 1;
    ids[key] = Number(
      db
        .prepare(
          `INSERT INTO translation_units
             (project_id, ordinal, source_hash, msgid, msgid_plural, msgstr, msgstr_plural, state, provenance)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'ok', 'glossary')`,
        )
        .run(projectId, n, `h${n}`, msgid, plural?.[0] ?? null, msgstr, plural?.[1] ?? null).lastInsertRowid,
    );
  };
  unit('a1', A, 'Edit post', 'Girdiyi düzenle');
  unit('a2', A, '%d post', '%d girdi', ['%d posts', '%d girdiler']);
  unit('a3', A, 'Bye', 'sil');
  unit('b1', B, 'View post', 'Girdiyi göster');
  unit('b2', B, 'Human one', 'İnsan');
  unit('b3', B, 'Human two', 'Insan');
  unit('b4', B, 'Human three', 'insan');
  unit('b5', B, 'Human four', 'İNSAN');
  unit('c1', C, 'Other post', 'Girdiyi başka');
}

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
beforeEach(seed);

const idsOf = (res: Record<string, any>): number[] => res.matches.map((m: { id: number }) => m.id).sort((x: number, y: number) => x - y);
const want = (...keys: string[]) => keys.map((k) => ids[k]!).sort((x, y) => x - y);

describe('search (the preview)', () => {
  it('covers all projects, or only the selected ones', async () => {
    const all = await search({ findText: 'Girdiyi', replaceText: 'Yazıyı' });
    expect(idsOf(all)).toEqual(want('a1', 'b1', 'c1'));
    expect(all.projectCount).toBe(3);
    expect(all.matches[0].proposedMsgstr).toBe('Yazıyı düzenle');

    const picked = await search({ findText: 'Girdiyi', replaceText: 'Yazıyı', projectIds: [A, B] });
    expect(idsOf(picked)).toEqual(want('a1', 'b1'));
    expect(picked.projectCount).toBe(2);
  });

  it('honours the singular / plural / both scope', async () => {
    const both = await search({ findText: 'girdi', replaceText: 'yazı', caseSensitive: false });
    expect(idsOf(both)).toEqual(want('a1', 'a2', 'b1', 'c1'));

    // 'girdiler' lives only in the plural text.
    expect((await search({ findText: 'girdiler', targetScope: 'singular' })).total).toBe(0);
    expect(idsOf(await search({ findText: 'girdiler', targetScope: 'plural' }))).toEqual(want('a2'));
    expect(idsOf(await search({ findText: 'girdiler' }))).toEqual(want('a2'));

    const singular = await search({ findText: 'girdi', replaceText: 'yazı', targetScope: 'singular', sourceText: '%d post', caseSensitive: true });
    expect(singular.matches[0].proposedMsgstr).toBe('%d yazı');
    expect(singular.matches[0].proposedMsgstrPlural).toBe('%d girdiler'); // plural untouched
    const plural = await search({ findText: 'girdi', replaceText: 'yazı', targetScope: 'plural', caseSensitive: true });
    expect(plural.matches[0].proposedMsgstr).toBe('%d girdi'); // singular untouched
    expect(plural.matches[0].proposedMsgstrPlural).toBe('%d yazıler');
  });

  it('filters by the source text', async () => {
    const res = await search({ findText: 'Girdiyi', sourceText: 'Edit', caseSensitive: true });
    expect(idsOf(res)).toEqual(want('a1'));
    // The source filter is English: case-insensitive it ignores case.
    expect(idsOf(await search({ findText: 'Girdiyi', sourceText: 'VIEW POST', caseSensitive: false }))).toEqual(want('b1'));
    expect((await search({ findText: 'Girdiyi', sourceText: 'VIEW POST', caseSensitive: true })).total).toBe(0);
  });

  it('is byte-exact when case-sensitive and Turkish-aware when not', async () => {
    expect(idsOf(await search({ findText: 'insan', caseSensitive: true }))).toEqual(want('b4'));
    // İ pairs with i: İnsan, insan, İNSAN. Not Insan (I pairs with ı).
    expect(idsOf(await search({ findText: 'insan', caseSensitive: false }))).toEqual(want('b2', 'b4', 'b5'));
    expect(idsOf(await search({ findText: 'İNSAN', caseSensitive: false }))).toEqual(want('b2', 'b4', 'b5'));
    // I pairs with ı: only Insan.
    expect(idsOf(await search({ findText: 'ınsan', caseSensitive: false }))).toEqual(want('b3'));
    expect(idsOf(await search({ findText: 'INSAN', caseSensitive: false }))).toEqual(want('b3'));
  });
});

describe('replace as a background job', () => {
  it('replaces the selected rows only, as review + human, and reports consistent progress', async () => {
    const snapshots = await replace({
      findText: 'Girdiyi',
      replaceText: 'Yazıyı',
      caseSensitive: true,
      unitIds: [ids.a1, ids.b1],
    });
    for (const s of snapshots) {
      expect(s.done + s.remaining).toBe(s.total);
      expect(s.projects.reduce((sum, p) => sum + p.done, 0)).toBe(s.done);
    }
    const last = snapshots.at(-1)!;
    expect(last.state).toBe('done');
    expect(last.total).toBe(2);
    expect(last.done).toBe(2);
    expect(last.remaining).toBe(0);
    expect(last.projects.map((p) => p.name)).toEqual(['Alfa', 'Beta']);
    expect(last.result).toMatchObject({ changed: 2, skipped: 0, blocked: 0, projectCount: 2 });

    expect(row('a1')).toMatchObject({ msgstr: 'Yazıyı düzenle', state: 'review', provenance: 'human', blocked: 0 });
    expect(row('b1')).toMatchObject({ msgstr: 'Yazıyı göster', state: 'review', provenance: 'human' });
    expect(row('c1')).toMatchObject({ msgstr: 'Girdiyi başka', state: 'ok', provenance: 'glossary' });

    // The ticket is collectable through the shared jobs endpoint.
    const started = await post('/api/multi-replace/execute', { findText: 'Yazıyı', replaceText: 'Girdiyi', unitIds: [ids.a1] });
    for (let i = 0; i < 100; i++) {
      const p = (await (await fetch(`${base}/api/multi-replace/progress/${started.job}`)).json()) as MultiReplaceProgress;
      if (p.state !== 'running') break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
    const ticket = (await (await fetch(`${base}/api/jobs/${started.job}`)).json()) as { done: boolean; result: { changed: number } };
    expect(ticket).toMatchObject({ done: true, result: { changed: 1 } });
  });

  it('replaces every match when no rows are named, including the plural text', async () => {
    const last = (await replace({ findText: 'girdi', replaceText: 'yazı', caseSensitive: false, targetScope: 'all' })).at(-1)!;
    expect(last.state).toBe('done');
    expect(last.result.changed).toBe(4);
    expect(row('a2')).toMatchObject({ msgstr: '%d yazı', msgstrPlural: '%d yazıler', state: 'review' });
    expect(row('c1').msgstr).toBe('yazıyi başka');
  });

  it('turns a row whose translation becomes empty back into untranslated', async () => {
    const last = (await replace({ findText: 'sil', replaceText: '', caseSensitive: true })).at(-1)!;
    expect(last.result).toMatchObject({ changed: 1, cleared: 1 });
    expect(row('a3')).toMatchObject({ msgstr: null, state: 'untranslated', provenance: null, blocked: 0 });
  });

  it('marks a rewrite that breaks a check as blocked', async () => {
    const last = (await replace({ findText: 'Girdiyi', replaceText: '%s', caseSensitive: true, unitIds: [ids.a1] })).at(-1)!;
    expect(last.result).toMatchObject({ changed: 1, blocked: 1 });
    expect(row('a1')).toMatchObject({ state: 'review', blocked: 1 });
  });

  it('skips and counts a row that changed after the preview', async () => {
    const preview = await search({ findText: 'Girdiyi', replaceText: 'Yazıyı' });
    expect(preview.total).toBe(3);
    // The owner edits one row meanwhile; it no longer has the text the preview saw.
    db.prepare(`UPDATE translation_units SET msgstr = 'Elle düzeltildi' WHERE id = ?`).run(ids.b1);
    db.prepare(`DELETE FROM translation_units WHERE id = ?`).run(ids.c1);

    const last = (await replace({ findText: 'Girdiyi', replaceText: 'Yazıyı', unitIds: idsOf(preview) })).at(-1)!;
    expect(last.result).toMatchObject({ changed: 1, skipped: 2 });
    expect(row('b1')).toMatchObject({ msgstr: 'Elle düzeltildi', state: 'ok' });
    expect(row('a1').msgstr).toBe('Yazıyı düzenle');
  });

  it('never touches another project when the request is fixed to one', async () => {
    // Named rows from other projects are skipped…
    let last = (
      await replace({ findText: 'Girdiyi', replaceText: 'Yazıyı', projectIds: [A], unitIds: [ids.a1, ids.b1, ids.c1] })
    ).at(-1)!;
    expect(last.result).toMatchObject({ changed: 1, skipped: 2 });
    expect(row('b1').msgstr).toBe('Girdiyi göster');
    expect(row('c1').msgstr).toBe('Girdiyi başka');

    // …and so is a replace-all.
    seed();
    last = (await replace({ findText: 'Girdiyi', replaceText: 'Yazıyı', projectIds: [B] })).at(-1)!;
    expect(last.result).toMatchObject({ changed: 1, projectCount: 1 });
    expect(row('a1').msgstr).toBe('Girdiyi düzenle');
    expect(row('b1').msgstr).toBe('Yazıyı göster');
    expect(row('c1').msgstr).toBe('Girdiyi başka');
  });

  it('answers 400 for an empty search text and never treats an empty row list as everything', async () => {
    const empty = await post('/api/multi-replace/execute', { findText: '', replaceText: 'x' });
    expect(empty.error).toMatch(/boş/);
    const none = await replace({ findText: 'Girdiyi', replaceText: 'Yazıyı', unitIds: [] });
    expect(none.at(-1)!.result.changed).toBe(0);
    expect(row('a1').msgstr).toBe('Girdiyi düzenle');
  });
});

describe('batching', () => {
  it('reports the current project and entry per batch, with done + remaining = total', async () => {
    const progress = createProgress();
    const snapshots: MultiReplaceProgress[] = [];
    const result = await runMultiReplace(
      db,
      { findText: 'Girdiyi', replaceText: 'Yazıyı' },
      progress,
      { batchSize: 1, onProgress: (s) => snapshots.push(s) },
    );
    expect(result.changed).toBe(3);
    for (const s of snapshots) expect(s.done + s.remaining).toBe(s.total);
    // While rows are pending, the snapshot names the project and entry about to be rewritten.
    const named = snapshots.filter((s) => s.state === 'running' && s.currentEntry !== null);
    expect(named.map((s) => [s.currentProject, s.currentEntry])).toEqual(
      expect.arrayContaining([['Alfa', 'Edit post'], ['Beta', 'View post'], ['Gamma', 'Other post']]),
    );
    expect(snapshots.map((s) => s.done)).toEqual([...snapshots.map((s) => s.done)].sort((x, y) => x - y));
    expect(snapshots.at(-1)).toMatchObject({ state: 'done', done: 3, remaining: 0 });
    expect(snapshots.at(-1)!.projects.map((p) => [p.name, p.done, p.total])).toEqual([
      ['Alfa', 1, 1],
      ['Beta', 1, 1],
      ['Gamma', 1, 1],
    ]);
  });

  it('is atomic per batch: a failure stops the job, keeps earlier batches, and logs an error', async () => {
    db.exec(
      `CREATE TRIGGER boom BEFORE UPDATE ON translation_units WHEN NEW.id = ${ids.c1}
       BEGIN SELECT RAISE(ABORT, 'disk on fire'); END`,
    );
    try {
      const progress = createProgress();
      await expect(
        runMultiReplace(db, { findText: 'Girdiyi', replaceText: 'Yazıyı' }, progress, { batchSize: 1 }),
      ).rejects.toThrow(/disk on fire.*2 satır zaten değiştirilmişti/);
      expect(progress.state).toBe('failed');
      expect(progress.result.changed).toBe(2);
      expect(row('a1').msgstr).toBe('Yazıyı düzenle');
      expect(row('b1').msgstr).toBe('Yazıyı göster');
      expect(row('c1').msgstr).toBe('Girdiyi başka');
      const logged = db.prepare(`SELECT level, category, message FROM system_logs WHERE category = 'multi_replace'`).all() as {
        level: string;
        message: string;
      }[];
      expect(logged).toHaveLength(1);
      expect(logged[0]!.level).toBe('error');
    } finally {
      db.exec(`DROP TRIGGER boom`);
    }
  });
});

describe('MultiReplace.vue shape', () => {
  const source = readFileSync(new URL('../panel/src/MultiReplace.vue', import.meta.url), 'utf-8');
  const template = source.slice(source.indexOf('<template>'));
  const script = source.split('<template>')[0]!;

  it('shows a progress bar with N / M, the current project and entry, and a per-project breakdown', () => {
    expect(template).toContain('data-testid="replace-progress"');
    expect(template).toMatch(/<progress[\s\S]*?:value="progress \? progress\.done : 0"/);
    expect(template).toContain('progress.done : 0 }} / {{ progress ? progress.total');
    expect(template).toContain('progress.currentProject');
    expect(template).toContain('progress.currentEntry');
    expect(template).toMatch(/v-for="p in progress\.projects"/);
    expect(template).toContain('data-testid="replace-summary"');
    expect(template).toContain('lastResult.skipped');
    expect(script).toMatch(/fetchMultiReplaceProgress\(job\)/);
    expect(script).toMatch(/startMultiReplace\(/);
  });

  it('locks every control while searching or replacing', () => {
    expect(script).toMatch(/const busy = computed\(\(\) => searching\.value \|\| replacing\.value\)/);
    expect(template).not.toContain('searching || replacing');
    const controls = template.match(/<(input|select|button)\b[^>]*?>/g)!;
    const unlocked = controls.filter((tag) => !tag.includes(':disabled="busy') && !/:disabled="[^"]*busy/.test(tag));
    // Every control is wired to `busy`, except those inside multi-line tags checked separately below.
    expect(controls.length - unlocked.length).toBeGreaterThanOrEqual(10);
    for (const tag of template.match(/<button[\s\S]*?>/g)!) {
      expect(tag, tag).toMatch(/:disabled="[^"]*busy/);
    }
    expect(script).toMatch(/replacing\.value = true/);
    expect(script).toMatch(/finally \{\s*replacing\.value = false;/);
  });

  it('takes an optional projectId, hides the picker and emits changed', () => {
    expect(script).toMatch(/defineProps<\{ projectId\?: number; projectName\?: string \}>/);
    expect(script).toMatch(/defineEmits<\{ \(e: 'changed'\): void; \(e: 'busy', busy: boolean\): void \}>/);
    expect(script).toMatch(/\? \[props\.projectId!\]/);
    expect(template).toMatch(/v-if="!fixed" class="form-group project-group"/);
    expect(template).toContain('data-testid="fixed-project-note"');
    expect(script).toContain("emit('changed')");
    expect(template).toContain(':class="{ embedded: fixed }"');
  });

  it('offers to select the whole match set when the preview is truncated, and sends no ids for it', () => {
    expect(template).toContain('data-testid="select-all-matching"');
    expect(template).toContain('satırın tümünü seç');
    expect(template).toMatch(/@click="selectAllMatching"/);
    expect(script).toMatch(/allMatching\.value \? undefined : Array\.from\(selectedIds\.value\)/);
  });

  it('has project scope all / selected, target scope and the case option', () => {
    expect(template).toContain('v-model="projectScope"');
    expect(template).toContain('data-testid="project-picker"');
    expect(template).toMatch(/@change="togglePicked\(p\.id\)"/);
    expect(template).toContain('v-model="targetScope"');
    expect(template).toContain('v-model="caseSensitive"');
    expect(template).toContain('Yalnızca tekil');
    expect(template).toContain('Yalnızca çoğul');
  });
});

describe('case-insensitive search with punctuation', () => {
  it('does not throw on a hyphen and still matches literally', async () => {
    const { createReplacer } = await import('../src/server/multiReplace.ts');
    expect(createReplacer('e-posta', 'ileti', false)('E-POSTA adresi')).toBe('ileti adresi');
    expect(createReplacer('a.b', 'X', false)('axb A.B')).toBe('axb X');
  });
});

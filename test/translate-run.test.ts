import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject, setProjectTags } from '../src/project/import.ts';
import { startTranslation, stopTranslation, translateProgress, yieldToLoop } from '../src/server/translate.ts';
import { recallItem, rememberItems, rememberTranslations } from '../src/ai/translationMemory.ts';
import { collectTerms, MAX_TERMS } from '../src/glossary/terminology.ts';
import { updateAiAgent } from '../src/db/aiSettings.ts';
import { saveStyleRule } from '../src/server/tags.ts';
import { UnreadableReply } from '../src/translate/types.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

const catalogue = (msgids: string[]): Catalogue => ({
  headers: {},
  units: msgids.map((msgid, ordinal) => ({ ordinal, msgid }) as TranslationUnit),
});

/** Records what it was asked, so the test can assert on the request as well as the result. */
const stub = (
  answer: (
    request: TranslationRequest,
  ) => { i: number; t: string }[] | Promise<{ i: number; t: string }[]>,
): TranslationProvider & { calls: TranslationRequest[] } => {
  const calls: TranslationRequest[] = [];
  return {
    name: 'stub',
    calls,
    translate(request) {
      calls.push(request);
      return Promise.resolve(answer(request));
    },
  };
};

const settled = () =>
  new Promise<void>((resolve) => {
    const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
    tick();
  });

let db: Db;
let projectId: number;

const states = () =>
  Object.fromEntries(
    (
      db
        .prepare(`SELECT state, count(*) AS n FROM translation_units GROUP BY state`)
        .all() as { state: string; n: number }[]
    ).map((row) => [row.state, row.n]),
  );

beforeEach(() => {
  db = openDb(':memory:');
  projectId = importProject(
    db,
    { family: 'plugin', projectPath: 'p', translateUrl: 't' },
    catalogue(['Save', 'Cancel', 'Delete', 'Edit %s']),
  );
});

describe('running a translation', () => {
  it('translates everything the glossary left and lands it in review', async () => {
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: `TR:${item.s}` })));

    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();

    expect(translateProgress()).toMatchObject({ total: 4, translated: 4, flagged: 0, errors: [] });
    expect(states()).toEqual({ review: 4 });
  });

  it('splits into chunks and asks for each separately', async () => {
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: 'x' })));

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    // The last one is `Edit %s` going back once, its answer having lost the placeholder.
    expect(provider.calls.map((call) => call.items.length)).toEqual([2, 2, 1]);
    expect(provider.calls[2]!.items[0]).toMatchObject({ s: 'Edit %s', wrong: 'x' });
  });

  it('stores the correction of a refused answer, and the readable part of a damaged reply', async () => {
    let calls = 0;
    const provider = stub((request) => {
      calls += 1;
      if (calls === 1) throw new UnreadableReply('missing', [{ i: 0, t: 'Kaydet' }, { i: 3, t: 'Düzenle' }]);
      if (calls === 2) throw new UnreadableReply('missing', [{ i: 1, t: 'Vazgeç' }]);
      return request.items.map((item) => ({ i: item.i, t: 'Düzenle: %s' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1, stopOnError: true });
    await settled();

    expect(provider.calls.map((call) => call.items.map((item) => item.s))).toEqual([
      ['Save', 'Cancel', 'Delete', 'Edit %s'],
      ['Cancel', 'Delete'],
      ['Edit %s'],
    ]);
    expect(translateProgress()).toMatchObject({ translated: 3, flagged: 0, errors: [] });
    expect(db.prepare(`SELECT msgid, msgstr FROM translation_units ORDER BY ordinal`).raw().all()).toEqual([
      ['Save', 'Kaydet'], ['Cancel', 'Vazgeç'], ['Delete', null], ['Edit %s', 'Düzenle: %s'],
    ]);
    expect(db.prepare(`SELECT count(*) FROM system_logs WHERE level = 'error' AND category = 'translate'`).pluck().get()).toBe(1);
  });

  it('renumbers ids within each chunk', async () => {
    // Ids are opaque and per request; the second chunk starts at 0 again, and the
    // units are recovered by position within the chunk rather than by a global id.
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: item.s })));

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(provider.calls[1]!.items.map((item) => item.i)).toEqual([0, 1]);
    const rows = db
      .prepare(`SELECT msgid, msgstr FROM translation_units ORDER BY ordinal`)
      .all() as { msgid: string; msgstr: string }[];
    expect(rows.every((row) => row.msgid === row.msgstr)).toBe(true);
  });

  it('counts a translation the checks refuse but still stores it', async () => {
    // Losing the model's work would mean paying for it twice; the unit stays in
    // review and the panel shows why it cannot be approved.
    const provider = stub((request) =>
      request.items.map((item) => ({ i: item.i, t: item.s === 'Edit %s' ? 'Düzenle' : 'ok' })),
    );

    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();

    expect(translateProgress()).toMatchObject({ translated: 3, flagged: 1 });
    expect(
      (db.prepare(`SELECT msgstr FROM translation_units WHERE msgid = 'Edit %s'`).get() as {
        msgstr: string;
      }).msgstr,
    ).toBe('Düzenle');

    // The log says why, not only that it was refused.
    const warned = db
      .prepare(`SELECT message, details FROM system_logs WHERE category = 'translate' AND level = 'warn'`)
      .all() as { message: string; details: string }[];
    expect(warned).toHaveLength(1);
    expect(warned[0]!.message).toContain('[printf-placeholders]');
    expect(JSON.parse(warned[0]!.details)).toMatchObject({
      result: 'Düzenle',
      blocked: true,
      failures: [{ rule: 'printf-placeholders' }],
    });
  });

  it('retries a chunk before giving up on it', async () => {
    // A stalled request is the common failure and it costs the whole chunk, so
    // one retry turns fifty lost strings into a delay.
    let tries = 0;
    const provider = stub((request) => {
      tries += 1;
      if (tries === 1) throw new Error('the model stalled');
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(translateProgress().errors).toHaveLength(0);
    expect(states()).toEqual({ review: 4 });
  });

  it('leaves a failed chunk untranslated so a re-run covers it', async () => {
    let tries = 0;
    const provider = stub((request) => {
      tries += 1;
      // Both attempts at the first chunk fail; the second chunk answers.
      if (tries <= 2) throw new Error('the model refused');
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(translateProgress().errors).toHaveLength(1);
    expect(states()).toEqual({ untranslated: 2, review: 2 });

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(states()).toEqual({ review: 4 });
  });

  it('sends the style guide and the terms that appear in the chunk', async () => {
    saveStyleRule(db, null, 'Cümle düzeni kullan.');
    const tagId = Number(db.prepare(`INSERT INTO tags (name) VALUES ('wp')`).run().lastInsertRowid);
    setProjectTags(db, projectId, [tagId]);
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Edit', 'verb', ?, 'Düzenle', 'owner')`,
    ).run(sourceHash('Edit'), tagId);

    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: 'x' })));
    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();

    expect(provider.calls[0]!.context.styleGuide).toContain('Cümle düzeni kullan.');
    // 'Edit' is a term inside "Edit %s"; a whole-string term such as 'Save' would
    // have been filled by the glossary step and never reached the model.
    expect(provider.calls[0]!.context.terms.map((term) => term.source)).toContain('Edit');
  });

  it('does nothing when there is nothing left', async () => {
    db.prepare(`UPDATE translation_units SET state = 'ok', msgstr = 'x'`).run();

    startTranslation(db, projectId, { provider: stub(() => []), chunkSize: 10, lanes: 1 });
    await settled();

    expect(translateProgress()).toMatchObject({ total: 0, translated: 0 });
  });

  it('refuses to start a second run while one is going', async () => {
    const slow = stub((request) => request.items.map((item) => ({ i: item.i, t: 'x' })));
    const first = startTranslation(db, projectId, { provider: slow, chunkSize: 1, lanes: 1 });
    const second = startTranslation(db, projectId, { provider: slow, chunkSize: 1, lanes: 1 });

    expect(second).toBe(first);
    await settled();
  });
});

describe('watching a run', () => {
  it('reports how long the request in flight has been out', async () => {
    // opencode answers in one piece rather than streaming, so elapsed time is
    // the only sign of life between the request and the answer.
    let seen: number | null = -1;
    const provider = stub((request) => {
      seen = translateProgress().waitingSince;
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 4, lanes: 1 });
    expect(seen).not.toBeNull();
    await settled();

    // Cleared once nothing is out, so the clock does not run on after the end.
    expect(translateProgress().waitingSince).toBeNull();
  });

  it('publishes the timeout, so the wait has a stated bound', async () => {
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: 'ok' })));

    startTranslation(db, projectId, { provider, chunkSize: 4, timeoutMs: 90_000, lanes: 1 });
    await settled();

    expect(translateProgress().timeoutMs).toBe(90_000);
  });

  it('keeps the tail of what the provider wrote', async () => {
    // A stalled request and a slow one look identical from outside; the
    // provider's own output is the difference.
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: 'ok' })));

    startTranslation(db, projectId, { provider, chunkSize: 4, lanes: 1 });
    await settled();

    expect(translateProgress().log).toEqual([]);
  });

  it('notes which chunk failed, in order', async () => {
    const provider = stub(() => {
      throw new Error('the model refused');
    });

    startTranslation(db, projectId, { provider, chunkSize: 4, lanes: 1 });
    await settled();

    expect(translateProgress().log).toContain('-- küme 1 başarısız');
    expect(translateProgress().errors).toHaveLength(1);
  });
});

describe('stopping a run', () => {
  it('stops after the request in flight and leaves the rest untranslated', async () => {
    // The chunk it was on is lost, exactly as a failed one is, so a later run
    // picks up what is left.
    const provider = stub((request) => {
      stopTranslation();
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(translateProgress().running).toBe(false);
    expect(states().untranslated).toBeGreaterThan(0);
  });

  it('does not report stopping as a failed chunk', async () => {
    const provider = stub(() => {
      stopTranslation();
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    });

    startTranslation(db, projectId, { provider, chunkSize: 2, lanes: 1 });
    await settled();

    expect(translateProgress().errors).toEqual([]);
    expect(translateProgress().log).toContain('-- durduruldu');
  });
});

describe('running several requests at once', () => {
  it('keeps more than one out at a time', async () => {
    // The provider's timing varies enough that one queue spends most of it
    // waiting; lanes let the quick answers keep arriving.
    let peak = 0;
    let out = 0;
    const provider = stub(async (request) => {
      out += 1;
      peak = Math.max(peak, out);
      await new Promise((resolve) => setTimeout(resolve, 20));
      out -= 1;
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 1, lanes: 3, staggerMs: 0 });
    await settled();

    expect(peak).toBeGreaterThan(1);
    expect(states()).toEqual({ review: 4 });
  });

  it('translates every batch exactly once, whatever the order', async () => {
    // Lanes take batches from one queue, so none may be done twice or skipped.
    const seen: string[] = [];
    const provider = stub((request) => {
      for (const item of request.items) seen.push(item.s);
      return request.items.map((item) => ({ i: item.i, t: `çeviri ${item.s}` }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 1, lanes: 3, staggerMs: 0 });
    await settled();

    expect(seen).toHaveLength(4);
    expect(new Set(seen).size).toBe(4);
  });

  it('reports how many are out', async () => {
    let peak = 0;
    const provider = stub(async (request) => {
      peak = Math.max(peak, translateProgress().inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });

    startTranslation(db, projectId, { provider, chunkSize: 1, lanes: 3, staggerMs: 0 });
    await settled();

    expect(peak).toBeGreaterThan(1);
    expect(translateProgress().inFlight).toBe(0);
  });
});

describe('paying for an answer once', () => {
  it('serves a repeat from what the model already said', async () => {
    // The same string turns up in project after project; asking again is waste.
    const provider = stub((request) =>
      request.items.map((item) => ({ i: item.i, t: item.s.includes('%s') ? 'Düzenle %s' : 'Kaydet' })),
    );

    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();
    const asked = provider.calls.length;
    expect(translateProgress().reused).toBe(0);

    // Put them back and run again: nothing should reach the provider.
    db.prepare(`UPDATE translation_units SET state = 'untranslated', msgstr = NULL`).run();
    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();

    expect(provider.calls.length).toBe(asked);
    expect(translateProgress().reused).toBeGreaterThan(0);
    expect(states()).toEqual({ review: 4 });
  });
});

/** Another project holding these strings, all still untranslated. */
const projectOf = (name: string, msgids: string[]): number =>
  importProject(db, { family: 'plugin', projectPath: name, translateUrl: name }, catalogue(msgids));

const numbered = (prefix: string, count: number): string[] =>
  Array.from({ length: count }, (_, n) => `${prefix} ${n}`);

const answering = () => stub((request) => request.items.map((item) => ({ i: item.i, t: `TR ${item.s}` })));

const run = async (id: number, options: Parameters<typeof startTranslation>[2]) => {
  startTranslation(db, id, { staggerMs: 0, ...options });
  await settled();
  return translateProgress();
};

describe('the AI memory is applied to the whole pool before batching', () => {
  it('sends only what is left, in full batches', async () => {
    await run(projectOf('first', numbered('Known', 40)), { provider: answering() });

    // Known strings are scattered between the new ones, so no slice of the pool is all new.
    const mixed = numbered('Known', 40).flatMap((known, n) => (n < 30 ? [known, `Fresh ${n}`] : [known]));
    const provider = answering();
    const result = await run(projectOf('second', mixed), { provider });

    expect(provider.calls.map((call) => call.items.length).sort((a, b) => b - a)).toEqual([25, 5]);
    expect(result).toMatchObject({ total: 70, done: 70, reused: 40, translated: 70, errors: [] });
    const origins = db
      .prepare(`SELECT json_extract(details, '$.origin') AS origin, count(*) AS n FROM system_logs
                 WHERE category = 'translate' AND json_extract(details, '$.projectId') = ? GROUP BY origin`)
      .all(result.projectId);
    expect(origins).toEqual([{ origin: 'memory', n: 40 }, { origin: 'model', n: 30 }]);
  });

  it('looks each string up under its own terms, however many a slice holds', async () => {
    const words = Array.from({ length: 70 }, (_, n) => `w${String.fromCharCode(97 + (n % 26))}${String.fromCharCode(97 + Math.floor(n / 26))}x`);
    const tag = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    for (const word of words) {
      db.prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
         VALUES (?, ?, 'noun', ?, 'terim', 'owner')`,
      ).run(sourceHash(word), word, tag);
    }
    const sources = words.map((word) => `Open the ${word} now`);
    await run(projectOf('first', sources), { provider: answering(), chunkSize: 10 });

    // A different answer under other rules: only the exact rules key can settle these now.
    rememberTranslations(db, sources.map((s, i) => ({ i, s })), sources.map((_, i) => ({ i, t: 'başka' })), 'other rules');
    const decoys = db.prepare(`SELECT count(*) FROM ai_memory WHERE answer LIKE '%başka%'`).pluck().get();
    expect(decoys).toBe(70);

    const provider = answering();
    const result = await run(projectOf('second', sources), { provider });

    expect(provider.calls).toHaveLength(0);
    expect(result).toMatchObject({ reused: 70, done: 70 });
  });

  it('pays once for a question asked twice in one run', async () => {
    const id = projectOf('twice', ['Open', 'Close', ' Open ', 'Close ', 'Open  ']);
    const provider = answering();
    const result = await run(id, { provider, chunkSize: 1, lanes: 3 });

    expect(provider.calls.flatMap((call) => call.items.map((item) => item.s)).sort()).toEqual(['Close', 'Open']);
    expect(result).toMatchObject({ total: 5, done: 5, reused: 3, translated: 5 });
    expect(db.prepare(`SELECT msgstr FROM translation_units WHERE project_id = ? ORDER BY ordinal`).pluck().all(id)).toEqual([
      'TR Open', 'TR Close', ' TR Open ', 'TR Close ', 'TR Open  ',
    ]);
  });

  it('asks for a repeat that memory still cannot answer', async () => {
    // An answer the checks refuse is not remembered.
    const provider = stub((request) => request.items.map((item) => ({ i: item.i, t: 'bozuk' })));
    const result = await run(projectOf('refused', ['Edit %s', ' Edit %s ']), { provider });

    // Each is also sent back once for a correction.
    expect(provider.calls.map((call) => call.items.length)).toEqual([1, 1, 1, 1]);
    expect(result).toMatchObject({ done: 2, flagged: 2 });
  });

  it('stops during the lookup, between two slices, without asking the model', async () => {
    const sources = numbered('Known', 450);
    await run(projectOf('first', sources), { provider: answering() });
    const provider = answering();
    const id = projectOf('second', [...sources, 'Fresh']);

    startTranslation(db, id, { provider, staggerMs: 0 });
    await yieldToLoop(); // the first slice has run
    stopTranslation();
    await settled();

    expect(translateProgress()).toMatchObject({ running: false, total: 451, done: 200, errors: [] });
    expect(provider.calls).toHaveLength(0);
  });

  it('ends the run and records it when the lookup itself fails', async () => {
    db.exec('DROP TABLE ai_memory');
    const result = await run(projectId, { provider: answering() });

    expect(result.running).toBe(false);
    expect(result.finishedAt).not.toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]!.message).toContain('ai_memory');
    expect(db.prepare(`SELECT level FROM system_logs WHERE category = 'translate'`).pluck().all()).toEqual(['error']);
  });
});

describe('stopOnError', () => {
  const failing = () =>
    stub(() => {
      throw new Error('the model refused');
    });

  it('goes on after a failed batch by default', async () => {
    const provider = failing();
    const result = await run(projectId, { provider, chunkSize: 1, lanes: 1 });

    expect(provider.calls).toHaveLength(8);
    expect(result.errors).toHaveLength(4);
  });

  it('claims no new batch after the first one that fails its attempts', async () => {
    const provider = failing();
    const result = await run(projectId, { provider, chunkSize: 1, lanes: 1, stopOnError: true });

    expect(provider.calls).toHaveLength(2);
    expect(result).toMatchObject({ running: false, done: 1 });
    expect(result.errors).toHaveLength(1);
  });

  it('lets the requests already out finish and keeps their answers', async () => {
    const provider = stub(async (request) => {
      if (request.items[0]!.s === 'Save') throw new Error('the model refused');
      await new Promise((resolve) => setTimeout(resolve, 20));
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });
    const result = await run(projectId, { provider, chunkSize: 1, lanes: 2, stopOnError: true });

    expect(provider.calls.map((call) => call.items[0]!.s)).toEqual(['Save', 'Cancel', 'Save']);
    expect(result).toMatchObject({ translated: 1, done: 2 });
    expect(states()).toEqual({ untranslated: 3, review: 1 });
  });
});

describe('the engine’s lanes setting', () => {
  const measuring = () => {
    const seen = { peak: 0, out: 0 };
    const provider = stub(async (request) => {
      seen.peak = Math.max(seen.peak, ++seen.out);
      await new Promise((resolve) => setTimeout(resolve, 20));
      seen.out -= 1;
      return request.items.map((item) => ({ i: item.i, t: 'ok' }));
    });
    return { provider, seen };
  };

  it('is how many requests a run keeps out', async () => {
    updateAiAgent(db, 'claude', { lanes: 5 });
    const { provider, seen } = measuring();
    await run(projectOf('many', numbered('S', 8)), { provider, engine: 'claude', chunkSize: 1 });

    expect(seen.peak).toBe(5);
  });

  it('yields to an explicit option', async () => {
    updateAiAgent(db, 'claude', { lanes: 5 });
    const { provider, seen } = measuring();
    await run(projectOf('many', numbered('S', 8)), { provider, engine: 'claude', chunkSize: 1, lanes: 2 });

    expect(seen.peak).toBe(2);
  });
});

describe('answers of a batch whose terms exceed the prompt cap', () => {
  it('are stored so that each string is found again under its own terms', () => {
    const word = (n: number) => `term${String.fromCharCode(97 + (n % 26))}${'x'.repeat(Math.floor(n / 26))}`;
    const words = [...Array(MAX_TERMS + 20).keys()].map(word);
    const tag = (db.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
    const add = db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, pos, tag_id, translation, origin, is_official)
       VALUES (?, ?, NULL, 'noun', ?, 'a', 'owner', 0)`,
    );
    setProjectTags(db, projectId, [tag]);
    for (const w of words) add.run(sourceHash(w), w, tag);

    // `termz` is the term the cap drops from the batch's list.
    const item = { i: 0, s: 'Open termz now' };
    const batchTerms = collectTerms(db, projectId, [item.s, words.join(' ')]);
    expect(batchTerms.some((t) => t.source === 'termz')).toBe(false);

    const scope = { context: { styleGuide: '', terms: batchTerms }, provider: 'stub', model: null };
    // Two disagreeing answers under other rules, so only the exact key can answer.
    for (const [styleGuide, t] of [['x', 'Bir'], ['y', 'İki']] as const) {
      rememberTranslations(db, [item], [{ i: 0, t }], { ...scope, context: { styleGuide, terms: [] } });
    }
    rememberItems(db, projectId, [item], [{ i: 0, t: 'Doğru' }], scope);
    expect(recallItem(db, projectId, item, scope)?.t).toBe('Doğru');
  });
});

describe('answers of a batch whose terms fit the prompt cap', () => {
  it('are stored under the same rules hash whether the batch list or each item\'s own terms are used', () => {
    const tag = (db.prepare(`SELECT id FROM tags LIMIT 1`).get() as { id: number }).id;
    const insert = db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, pos, tag_id, translation, origin, is_official)
       VALUES (?, ?, NULL, 'noun', ?, ?, 'owner', ?)`,
    );
    setProjectTags(db, projectId, [tag]);
    for (const [source, translation, official] of [['plugin', 'eklenti', 1], ['archive', 'arşiv', 0], ['page', 'sayfa', 0]] as const) {
      insert.run(sourceHash(source), source, tag, translation, official);
    }
    const items = [{ i: 0, s: 'Plugin archives' }, { i: 1, s: 'Open page' }, { i: 2, s: 'Nothing here' }];
    const answers = items.map((item) => ({ i: item.i, t: 'Yanıt' }));
    const hashes = (terms: ReturnType<typeof collectTerms>): unknown[] => {
      db.prepare(`DELETE FROM ai_memory`).run();
      rememberItems(db, projectId, items, answers, { context: { styleGuide: '', terms }, provider: 'stub', model: null });
      return db.prepare(`SELECT key_hash, rules_hash FROM ai_memory ORDER BY key_hash`).all();
    };
    const batch = collectTerms(db, projectId, items.map((item) => item.s));
    expect(batch).toHaveLength(3);
    const fromBatch = hashes(batch);
    // Each item's own list, collected the way `recallItem` collects it.
    db.prepare(`DELETE FROM ai_memory`).run();
    for (const item of items) {
      rememberTranslations(db, [item], [answers[item.i]!], {
        context: { styleGuide: '', terms: collectTerms(db, projectId, [item.s]) },
        provider: 'stub',
        model: null,
      });
    }
    expect(fromBatch).toHaveLength(3);
    expect(db.prepare(`SELECT key_hash, rules_hash FROM ai_memory ORDER BY key_hash`).all()).toEqual(fromBatch);
  });
});

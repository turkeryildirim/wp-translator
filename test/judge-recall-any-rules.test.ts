import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { remember } from '../src/ai/memory.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { judgeKey, judgeLocally } from '../src/judge/verdict.ts';

const agy = vi.hoisted(() => ({
  calls: 0,
  ok: true,
}));

vi.mock('../src/translate/agy.ts', () => ({
  invokeAgy: (call: { prompt: string }) => {
    agy.calls += 1;
    const items = JSON.parse(call.prompt.slice(call.prompt.indexOf('JSON:\n') + 6)) as { i: number; k: string }[];
    return Promise.resolve(JSON.stringify(items.map((item) => ({ i: item.i, k: item.k, ok: agy.ok, why: 'x' }))));
  },
  agyItems: (stdout: string) => JSON.parse(stdout) as unknown[],
}));

const { judgeSubmissions } = await import('../src/server/judge.ts');

let db: Db;
const items = [{ id: 1, source: 'Hello', translation: 'Merhaba' }];

const store = (rules: string, verdict: 'agreed' | 'flagged' | 'unknown'): void =>
  remember(db, {
    kind: 'judgement',
    keyHash: judgeKey(items[0]!),
    rulesHash: rules,
    sourceText: 'Hello',
    question: { source: 'Hello', translation: 'Merhaba' },
    answer: { id: 0, verdict, basis: 'model', reason: 'r' },
    model: null,
    engine: 'agy',
  });

beforeEach(() => {
  db = openDb(':memory:');
  agy.calls = 0;
  agy.ok = true;
});

describe('judgements are recalled under any rules', () => {
  it('reuses a judgement stored under another style guide, engine and model, as memory', async () => {
    await judgeSubmissions(db, { items }, { engine: 'agy', model: 'a' });
    expect(agy.calls).toBe(1);

    const other = await judgeSubmissions(db, { items }, { engine: 'codex', model: 'b' });
    expect(agy.calls).toBe(1);
    expect(other.asked).toBe(0);
    expect(other.judgements[0]).toMatchObject({ verdict: 'agreed', basis: 'memory' });
  });

  it('reuses a stored rejection', async () => {
    store('r1', 'flagged');
    const result = await judgeSubmissions(db, { items });
    expect(result.asked).toBe(0);
    expect(result.judgements[0]).toMatchObject({ verdict: 'flagged', basis: 'memory' });
  });

  it('asks the model when stored verdicts disagree', async () => {
    store('r1', 'agreed');
    store('r2', 'flagged');
    const result = await judgeSubmissions(db, { items });
    expect(result.asked).toBe(1);
    expect(agy.calls).toBe(1);
  });

  it('asks the model when the stored verdict is unknown', async () => {
    store('r1', 'unknown');
    const result = await judgeSubmissions(db, { items });
    expect(result.asked).toBe(1);
  });
});

describe('Terim Bankası for judging is tag-independent', () => {
  it('settles an equal submission as exact under a tag the project lacks', () => {
    const other = Number(db.prepare(`INSERT INTO tags (name) VALUES ('other')`).run().lastInsertRowid);
    const wordpress = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
       VALUES (?, 'Save', NULL, ?, 'Kaydet', 'trusted')`,
    ).run(sourceHash('Save', undefined), other);

    expect(judgeLocally(db, { id: 1, source: 'Save', translation: 'Kaydet' }, [wordpress])).toMatchObject({
      verdict: 'exact',
      basis: 'glossary',
    });
    expect(judgeLocally(db, { id: 1, source: 'Save', translation: 'Kaydet' }, [])).toMatchObject({ verdict: 'exact' });
  });
});

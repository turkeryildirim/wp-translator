import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { createHash } from 'node:crypto';
import { rulesKey } from '../src/ai/memory.ts';
import { echoToken, JUDGE_PROMPT_TEMPLATE } from '../src/judge/prompt.ts';

const agy = vi.hoisted(() => ({
  calls: [] as { prompt: string; binary?: string }[],
  reply: (_items: { i: number; k: string }[]): unknown[] => [],
}));

vi.mock('../src/translate/agy.ts', () => ({
  invokeAgy: (call: { prompt: string; binary?: string }) => {
    agy.calls.push({ prompt: call.prompt, ...(call.binary ? { binary: call.binary } : {}) });
    const items = JSON.parse(call.prompt.slice(call.prompt.indexOf('JSON:\n') + 6)) as { i: number; k: string }[];
    return Promise.resolve(JSON.stringify(agy.reply(items)));
  },
  agyItems: (stdout: string) => JSON.parse(stdout) as unknown[],
}));

const { judgeSubmissions } = await import('../src/server/judge.ts');
const { judgeRulesKey, readOpinions } = await import('../src/judge/ask.ts');

let db: Db;
let tagId: number;

beforeEach(() => {
  db = openDb(':memory:');
  tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
  agy.calls.length = 0;
  agy.reply = (items) => items.map((item) => ({ i: item.i, k: item.k, ok: true, why: 'Tamam.' }));
});

const submissions = [
  { id: 11, source: 'Save', translation: 'Kaydet' },
  { id: 22, source: 'Cancel', translation: 'İptal' },
];

describe('readOpinions integrity comes before the per-item checks', () => {
  const token = (index: number) => echoToken(submissions[index]!, index);

  it('turns the whole batch unknown for a duplicate hidden behind a malformed first item', () => {
    const out = readOpinions(submissions, [
      { i: 0, k: token(0), ok: 'yes' }, // malformed ok, but index 0 is spoken for
      { i: 0, k: token(0), ok: true },
      { i: 1, k: token(1), ok: true },
    ]);

    expect(out.map((j) => j.verdict)).toEqual(['unknown', 'unknown']);
    expect(out[1]!.reason).toMatch(/numaralandırma/);
  });

  it('still leaves only that row unknown when its ok is malformed and nothing is duplicated', () => {
    const out = readOpinions(submissions, [
      { i: 0, k: token(0), ok: 'yes' },
      { i: 1, k: token(1), ok: true },
    ]);

    expect(out.map((j) => j.verdict)).toEqual(['unknown', 'agreed']);
  });

  it('refuses a wrong token even when ok is malformed', () => {
    const out = readOpinions(submissions, [{ i: 0, k: 'wrong', ok: null }]);
    expect(out.every((j) => j.reason.includes('numaralandırma'))).toBe(true);
  });
});

describe('the judge cache key covers the prompt template', () => {
  const digest = (text: string) => createHash('sha256').update(text).digest('hex');
  const emptyTerms = digest(JSON.stringify([]));

  it('is derived from the digest of the static prompt text', () => {
    const context = { styleGuide: 'guide', terms: [] };
    const key = judgeRulesKey(context, { engine: 'agy', model: 'm' }, submissions[0]!);

    expect(key).toBe(
      rulesKey(JSON.stringify(['guide', 'agy', 'm', [], emptyTerms, digest(JUDGE_PROMPT_TEMPLATE)])),
    );
    // Without the template digest the key would be this one, which must differ.
    expect(key).not.toBe(rulesKey(JSON.stringify(['guide', 'agy', 'm', [], emptyTerms])));
  });

  it('serves a repeat from memory under the same rules', async () => {
    await judgeSubmissions(db, { items: [submissions[0]!] }, { engine: 'agy' });
    await judgeSubmissions(db, { items: [submissions[0]!] }, { engine: 'agy' });
    expect(agy.calls).toHaveLength(1);
  });
});

describe('the configured executable is spawned', () => {
  it('passes the command set in Settings to the engine', async () => {
    db.prepare(`UPDATE ai_agents SET command = '/opt/bin/agy-custom' WHERE id = 'agy'`).run();
    await judgeSubmissions(db, { items: [submissions[0]!] }, { engine: 'agy' });
    expect(agy.calls[0]!.binary).toBe('/opt/bin/agy-custom');
  });

  it('leaves the adapter default when no command is set', async () => {
    db.prepare(`UPDATE ai_agents SET command = '' WHERE id = 'agy'`).run();
    await judgeSubmissions(db, { items: [submissions[0]!] }, { engine: 'agy' });
    expect(agy.calls[0]!.binary).toBeUndefined();
  });
});

describe('a page that is only partly sent to the model', () => {
  it('asks about the undecided rows alone and joins every verdict to its own translationId', async () => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
       VALUES (?, 'Save', NULL, ?, 'Kaydet', 'trusted')`,
    ).run(sourceHash('Save', undefined), tagId);
    // The model flags what it is asked about, so a mis-join would be visible.
    agy.reply = (items) => items.map((item) => ({ i: item.i, k: item.k, ok: false, why: 'Model: yanlış.' }));

    const result = await judgeSubmissions(
      db,
      {
        items: [
          { id: 903, source: 'Hello world', translation: 'Selam dünya' }, // undecided -> model
          { id: 501, source: 'Save', translation: 'Kaydet' }, // glossary exact, local
          { id: 777, source: 'Delete %s', translation: 'Sil' }, // placeholder lost, local flag
          { id: 120, source: 'Good morning', translation: 'Günaydın' }, // undecided -> model
        ],
      },
      { engine: 'agy' },
    );

    // Only two of four reached the model, renumbered 0..1 for the batch.
    expect(result.asked).toBe(2);
    expect(agy.calls).toHaveLength(1);
    const sent = JSON.parse(agy.calls[0]!.prompt.slice(agy.calls[0]!.prompt.indexOf('JSON:\n') + 6)) as {
      i: number;
      s: string;
    }[];
    expect(sent.map((item) => [item.i, item.s])).toEqual([[0, 'Hello world'], [1, 'Good morning']]);

    const byId = new Map(result.judgements.map((j) => [j.id, j]));
    expect(result.judgements.map((j) => j.id)).toEqual([903, 501, 777, 120]);
    expect(byId.get(501)).toMatchObject({ verdict: 'exact', basis: 'glossary' });
    expect(byId.get(777)).toMatchObject({ verdict: 'flagged' });
    expect(byId.get(777)!.basis).not.toBe('model');
    expect(byId.get(903)).toMatchObject({ verdict: 'flagged', basis: 'model', reason: 'Model: yanlış.' });
    expect(byId.get(120)).toMatchObject({ verdict: 'flagged', basis: 'model' });
  });
});

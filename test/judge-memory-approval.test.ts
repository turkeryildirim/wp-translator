import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { rememberTranslations } from '../src/ai/translationMemory.ts';
import type { Judgement, OpenSubmission } from '../src/judge/verdict.ts';

const asked = vi.hoisted(() => ({ calls: [] as string[][] }));

vi.mock('../src/judge/ask.ts', async (original) => ({
  ...(await original<typeof import('../src/judge/ask.ts')>()),
  askModel: (_db: unknown, submissions: readonly OpenSubmission[]) => {
    asked.calls.push(submissions.map((s) => s.source));
    const judgements: Judgement[] = submissions.map((s) => ({
      id: s.id,
      verdict: 'agreed',
      basis: 'model',
      reason: 'model',
    }));
    return Promise.resolve({ judgements, asked: submissions.length });
  },
}));

const { judgeSubmissions } = await import('../src/server/judge.ts');

let db: Db;
const tagId = (): number => (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;

const remember = (source: string, t: string, scope: string, extra: { p?: string; tp?: string; c?: string } = {}): void =>
  rememberTranslations(
    db,
    [{ i: 1, s: source, ...(extra.p ? { p: extra.p } : {}), ...(extra.c ? { c: extra.c } : {}) }],
    [{ i: 1, t, ...(extra.tp ? { tp: extra.tp } : {}) }],
    scope,
  );

beforeEach(() => {
  db = openDb(':memory:');
  asked.calls.length = 0;
});

describe('approval from a stored AI translation', () => {
  it('approves an equal stored translation with basis memory, whatever rules it was stored under, without the model', async () => {
    remember('Open settings', 'Ayarları aç', 'guide one');
    remember('Open settings', 'Ayarları aç', 'guide two');

    const result = await judgeSubmissions(db, { items: [{ id: 7, source: 'Open settings', translation: 'Ayarları aç' }] });

    expect(asked.calls).toHaveLength(0);
    expect(result.judgements[0]).toMatchObject({ id: 7, verdict: 'agreed', basis: 'memory', reason: 'AI hafızasındaki çeviriyle aynı.' });
    expect(result.asked).toBe(0);
  });

  it('counts the use but writes no new memory row', async () => {
    remember('Open settings', 'Ayarları aç', 'g');
    const before = db.prepare(`SELECT count(*) n, sum(uses) u FROM ai_memory`).get() as { n: number; u: number };
    await judgeSubmissions(db, { items: [{ id: 1, source: 'Open settings', translation: 'Ayarları aç' }] });
    const after = db.prepare(`SELECT count(*) n, sum(uses) u FROM ai_memory`).get() as { n: number; u: number };

    expect(after.n).toBe(before.n);
    expect(after.u).toBe(before.u + 1);
  });

  it('approves a stored translation when only its casing differs', async () => {
    remember('Hello', 'Merhaba', 'g');

    const result = await judgeSubmissions(db, {
      items: [{ id: 1, source: 'Hello', translation: 'merhaba' }],
    });

    expect(asked.calls).toHaveLength(0);
    expect(result.judgements[0]).toMatchObject({ verdict: 'agreed', basis: 'memory' });
  });

  it('is not a rejection when the stored answer differs: the model is asked', async () => {
    remember('Open settings', 'Ayarları aç', 'g');

    const result = await judgeSubmissions(db, { items: [{ id: 1, source: 'Open settings', translation: 'Ayarları göster' }] });

    expect(asked.calls).toEqual([['Open settings']]);
    expect(result.judgements[0]).toMatchObject({ basis: 'model' });
  });

  it('keeps contexts apart', async () => {
    remember('Draft', 'Taslak', 'g', { c: 'post status' });

    await judgeSubmissions(db, { items: [{ id: 1, source: 'Draft', context: 'verb', translation: 'Taslak' }] });
    expect(asked.calls).toHaveLength(1);

    const same = await judgeSubmissions(db, { items: [{ id: 2, source: 'Draft', context: 'post status', translation: 'Taslak' }] });
    expect(same.judgements[0]).toMatchObject({ basis: 'memory' });
    expect(asked.calls).toHaveLength(1);
  });

  it('compares the plural too, and needs it when the source has one', async () => {
    remember('item', 'öğe', 'g', { p: 'items', tp: 'öğe' });

    const same = await judgeSubmissions(db, {
      items: [{ id: 1, source: 'item', sourcePlural: 'items', translation: 'öğe', translationPlural: 'öğe' }],
    });
    expect(same.judgements[0]).toMatchObject({ basis: 'memory' });

    await judgeSubmissions(db, {
      items: [{ id: 2, source: 'item', sourcePlural: 'items', translation: 'öğe', translationPlural: 'öğeler' }],
    });
    expect(asked.calls).toHaveLength(1);
  });

  it('never approves a submission that fails a heuristic check, even when the text is stored', async () => {
    const source = 'See https://a.example/docs';
    const translation = 'Bkz. https://b.example/docs';
    remember(source, translation, 'g');

    const result = await judgeSubmissions(db, { items: [{ id: 1, source, translation }] });

    expect(asked.calls).toEqual([[source]]);
    expect(result.judgements[0]).toMatchObject({ basis: 'model' });
  });

  it('a stored rejection of the same pair beats an equal stored translation', async () => {
    remember('Open settings', 'Ayarları aç', 'g');
    const { judgeKey } = await import('../src/judge/ask.ts');
    const { remember: store } = await import('../src/ai/memory.ts');
    const submission = { id: 1, source: 'Open settings', translation: 'Ayarları aç' };
    store(db, {
      kind: 'judgement',
      keyHash: judgeKey(submission),
      rulesHash: 'old-rules',
      sourceText: submission.source,
      question: { source: submission.source, translation: submission.translation },
      answer: { id: 0, verdict: 'flagged', basis: 'model', reason: 'Yanlış.' },
      model: null,
      engine: 'agy',
    });

    const { judgeLocally } = await import('../src/judge/verdict.ts');
    expect(judgeLocally(db, submission)).toBeNull();
  });

  it('lets the glossary decide first: an exact Sözlük wording is basis glossary', async () => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin, pos)
       VALUES (?, 'Save', NULL, ?, 'Kaydet', 'owner', 'verb')`,
    ).run(sourceHash('Save', undefined), tagId());
    remember('Save', 'Kaydet', 'g');

    const result = await judgeSubmissions(db, { items: [{ id: 1, source: 'Save', translation: 'Kaydet' }] });
    expect(result.judgements[0]).toMatchObject({ verdict: 'exact', basis: 'glossary' });
  });
});

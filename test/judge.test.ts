import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { isDecided, judgeLocally, type Judgement } from '../src/judge/verdict.ts';
import { readOpinions } from '../src/judge/ask.ts';
import { echoToken } from '../src/judge/prompt.ts';
import { sourceHash } from '../src/glossary/key.ts';

let db: Db;
let tagId: number;

const glossary = (source: string, translation: string): void => {
  db.prepare(
    `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
     VALUES (?, ?, NULL, ?, ?, 'trusted')`,
  ).run(sourceHash(source, undefined), source, tagId, translation);
};

const submission = (source: string, translation: string) => ({ id: 1, source, translation });

/** A decided local verdict; fails the test if the row was handed on instead. */
const decided = (result: ReturnType<typeof judgeLocally>): Judgement => {
  if (!result || !isDecided(result)) throw new Error('expected a local decision');
  return result;
};

/** The echo token the model has to send back for item `index` of `batch`. */
const tok = (batch: readonly { source: string; translation: string }[], index: number): string =>
  echoToken({ id: 0, ...batch[index]! }, index);

beforeEach(() => {
  db = openDb(':memory:');
  // The seed already creates this tag; the glossary's entries live under it.
  tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
});

describe('judging without a model', () => {
  it('can return only local decisions for the queue policy', async () => {
    glossary('Save', 'Kaydet');

    const { judgeSubmissions } = await import('../src/server/judge.ts');
    const result = await judgeSubmissions(db, {
      localOnly: true,
      items: [
        { id: 1, source: 'Save', translation: 'Kaydet' },
        { id: 2, source: 'Cancel', translation: 'Yok' },
      ],
    });

    expect(result.asked).toBe(0);
    expect(result.reused).toBe(0);
    expect(result.judgements).toEqual([
      expect.objectContaining({ id: 1, verdict: 'exact', basis: 'glossary' }),
      expect.objectContaining({ id: 2, verdict: 'unknown' }),
    ]);
  });

  it('approves what the glossary already says', () => {
    glossary('Save', 'Kaydet');

    expect(decided(judgeLocally(db, submission('Save', 'Kaydet'), [tagId]))).toMatchObject({
      verdict: 'exact',
      basis: 'glossary',
    });
  });

  it('flags an objective defect whatever the glossary thinks', () => {
    // bbPress ships this on a string GlotPress calls fuzzy: two placeholders in
    // the source, one in the translation. No model is needed to see it.
    const verdict = judgeLocally(
      db,
      submission('Use %1$s and %2$s', 'Yalnızca %s kullan'),
      [tagId],
    );

    expect(decided(verdict).verdict).toBe('flagged');
    expect(decided(verdict).basis).toBe('check');
    expect(decided(verdict).reason).toMatch(/placeholder/i);
  });

  it('does not reject a wording the glossary contradicts; the model gets the glossary as evidence', () => {
    // The glossary is one wording of a term, not the only correct one. Rejecting
    // on it alone threw out valid translations, so it is a hint for the model.
    glossary('Save', 'Kaydet');

    const result = judgeLocally(db, submission('Save', 'Sakla'), [tagId]);

    expect(result).not.toBeNull();
    expect(isDecided(result!)).toBe(false);
    expect(result).toMatchObject({
      evidence: [expect.stringContaining('Terim Bankası karşılığı: Kaydet')],
      fallback: { translation: 'Kaydet' },
    });
  });

  it('leaves the rest for the model rather than guessing', () => {
    expect(judgeLocally(db, submission('Unheard of', 'Hiç duyulmamış'), [tagId])).toBeNull();
  });

  it('checks the whitespace the glossary no longer stores', () => {
    // The glossary keeps the words; a submission that loses the source's padding
    // is still a defect and is caught here.
    glossary('Save', 'Kaydet');

    expect(decided(judgeLocally(db, submission('Save ', 'Kaydet'), [tagId]))).toMatchObject({
      verdict: 'flagged',
      proposal: 'Kaydet ',
    });
  });

  it('does not label an escaped quote repair as a whitespace fix', () => {
    const result = judgeLocally(
      db,
      submission('<a href="https://example.com">Docs</a>', '<a href=\\"https://example.com\\">Belgeler</a>'),
      [tagId],
    );

    expect(decided(result)).toMatchObject({
      verdict: 'flagged',
      reason: expect.stringContaining('HTML'),
    });
    expect(decided(result)).not.toHaveProperty('proposal');
  });
});

describe('what reached the model', () => {
  it('counts only the questions actually asked', async () => {
    // A submission the checks or the glossary settled never reaches the model,
    // and neither does one the store already answered.
    const { judgeSubmissions } = await import('../src/server/judge.ts');
    glossary('Save', 'Kaydet');

    const out = await judgeSubmissions(db, {
      items: [
        { id: 1, source: 'Save', translation: 'Kaydet' },
        { id: 2, source: 'Use %1$s', translation: 'Yalnızca' },
      ],
    });

    expect(out.asked).toBe(0);
    expect(out.reused).toBe(0);
    expect(out.judgements.map((j) => j.verdict)).toEqual(['exact', 'flagged']);
  });
});

describe('reading the model’s opinions', () => {
  const two = [
    { id: 10, source: 'One', translation: 'Bir' },
    { id: 20, source: 'Two', translation: 'İki' },
  ];

  it('matches opinions back by the id that was sent, not by order', () => {
    const out = readOpinions(two, [
      { i: 1, k: tok(two, 1), ok: false, why: 'Anlam yanlış.', mine: 'İkinci' },
      { i: 0, k: tok(two, 0), ok: true },
    ]);

    expect(out).toEqual([
      { id: 10, verdict: 'agreed', basis: 'model', reason: 'Kurallara uygun.' },
      {
        id: 20,
        verdict: 'flagged',
        basis: 'model',
        reason: 'Anlam yanlış.',
        expected: 'İkinci',
        proposal: 'İkinci',
      },
    ]);
  });

  it('offers no proposal for a wording that fails the checks', () => {
    // A proposal is applied to a live row on one click. Anything the checks
    // refuse must stay readable and stay unclickable.
    const out = readOpinions(
      [{ id: 30, source: 'Use %1$s and %2$s', translation: 'Yalnızca %s' }],
      [
        {
          i: 0,
          k: tok([{ source: 'Use %1$s and %2$s', translation: 'Yalnızca %s' }], 0),
          ok: false,
          why: 'Yer tutucu eksik.',
          mine: 'Sadece %s kullan',
        },
      ],
    );

    expect(out[0]!.expected).toBe('Sadece %s kullan');
    expect(out[0]).not.toHaveProperty('proposal');
  });

  it('offers no proposal for a plural source, which needs every form', () => {
    const out = readOpinions(
      [{ id: 40, source: '%s item', sourcePlural: '%s items', translation: '%s öge' }],
      [
        {
          i: 0,
          k: tok([{ source: '%s item', translation: '%s öge' }], 0),
          ok: false,
          why: 'Başka karşılık.',
          mine: '%s ürün',
        },
      ],
    );

    expect(out[0]!.expected).toBe('%s ürün');
    expect(out[0]).not.toHaveProperty('proposal');
  });

  it('treats silence as unknown, never as agreement', () => {
    // This decides whether somebody else's work gets approved.
    const out = readOpinions(two, [{ i: 0, k: tok(two, 0), ok: true }]);

    expect(out[1]).toMatchObject({ id: 20, verdict: 'unknown' });
  });

  it('treats an opinion without a verdict as silence', () => {
    const out = readOpinions(two, [{ i: 0, k: tok(two, 0) }]);

    expect(out.every((judgement) => judgement.verdict === 'unknown')).toBe(true);
  });

  it('omits the model’s own wording when it matches the submission', () => {
    const out = readOpinions([two[0]!], [{ i: 0, k: tok(two, 0), ok: true, mine: 'Bir' }]);

    expect(out[0]).not.toHaveProperty('expected');
  });

  it('includes glossary terminology section when terms are provided in JudgeContext', async () => {
    const { buildJudgePrompt } = await import('../src/judge/prompt.ts');
    const prompt = buildJudgePrompt({
      styleGuide: 'Özel rehber',
      terms: [{ source: 'Plugin', readings: [{ translation: 'Eklenti' }] }],
    });

    expect(prompt).toContain('SÖZLÜK');
    expect(prompt).toContain('- Plugin: Eklenti');
    expect(prompt).toContain('ÜSLUP REHBERİ:');
    expect(prompt).toContain('Özel rehber');
  });
});

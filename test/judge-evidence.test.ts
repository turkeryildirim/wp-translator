import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash, sourceVariantHash, sourceSkeletonHash } from '../src/glossary/key.ts';
import { isDecided, judgeLocally } from '../src/judge/verdict.ts';
import { isObjectiveRule, partitionFailures } from '../src/judge/rules.ts';
import { buildJudgePrompt, echoToken, toJudgeItems } from '../src/judge/prompt.ts';

// The model is a stub that records what it was shown and answers from `reply`.
const agy = vi.hoisted(() => ({
  prompts: [] as string[],
  models: [] as (string | undefined)[],
  reply: (_items: { i: number; k: string }[]): unknown[] => [],
}));

vi.mock('../src/translate/agy.ts', () => ({
  invokeAgy: (call: { prompt: string; model?: string }) => {
    agy.prompts.push(call.prompt);
    agy.models.push(call.model);
    const items = JSON.parse(call.prompt.slice(call.prompt.indexOf('JSON:\n') + 6)) as {
      i: number;
      k: string;
    }[];
    return Promise.resolve(JSON.stringify(agy.reply(items)));
  },
  agyItems: (stdout: string) => JSON.parse(stdout) as unknown[],
}));

const { judgeSubmissions } = await import('../src/server/judge.ts');

let db: Db;
let tagId: number;

const glossary = (source: string, translation: string, contexts: string[] = []): number => {
  const id = Number(
    db
      .prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
         VALUES (?, ?, NULL, ?, ?, 'trusted')`,
      )
      .run(sourceHash(source, undefined), source, tagId, translation).lastInsertRowid,
  );
  for (const msgctxt of contexts) {
    db.prepare(`INSERT INTO glossary_entry_contexts (entry_id, msgctxt) VALUES (?, ?)`).run(id, msgctxt);
  }
  return id;
};

beforeEach(() => {
  db = openDb(':memory:');
  tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
  agy.prompts.length = 0;
  agy.models.length = 0;
  agy.reply = (items) => items.map((item) => ({ i: item.i, k: item.k, ok: true }));
});

describe('which rules may decide without a model', () => {
  it('lists exactly the objective rules; anything else, including a future id, is heuristic', () => {
    for (const rule of [
      'empty',
      'printf-placeholders',
      'brace-placeholders',
      'html-tags',
      'plural-missing',
      'leading-whitespace',
      'trailing-whitespace',
    ]) {
      expect(isObjectiveRule(rule)).toBe(true);
    }
    for (const rule of [
      'number-plural-noun',
      'suffix-on-placeholder',
      'brand-casing',
      'brand-apostrophe',
      'some-rule-added-next-year',
    ]) {
      expect(isObjectiveRule(rule)).toBe(false);
    }
    expect(
      partitionFailures([{ rule: 'html-tags' }, { rule: 'brand-casing' }]),
    ).toEqual({ objective: [{ rule: 'html-tags' }], heuristic: [{ rule: 'brand-casing' }] });
  });

  it('sends a heuristic-only failure to the model, carrying the message as evidence', () => {
    const result = judgeLocally(db, { id: 1, source: '%d files', translation: '%d dosyalar' }, [tagId]);

    expect(result).not.toBeNull();
    expect(isDecided(result!)).toBe(false);
    expect((result as { evidence: string[] }).evidence[0]).toMatch(/^Kalite uyarısı:/);
  });

  it('still rejects locally when an objective failure sits beside a heuristic one', () => {
    const result = judgeLocally(db, { id: 1, source: '%d files and %s', translation: '%d dosyalar' }, [tagId]);

    expect(result && isDecided(result) && result.basis).toBe('check');
  });
});

describe('the glossary as evidence, not as a verdict', () => {
  it('accepts an exact glossary match with no context on the submission', () => {
    glossary('Save', 'Kaydet');
    const result = judgeLocally(db, { id: 1, source: 'Save', translation: 'Kaydet' }, [tagId]);

    expect(result).toMatchObject({ verdict: 'exact', basis: 'glossary' });
  });

  it('accepts a context the entry was recorded with', () => {
    glossary('Draft', 'Taslak', ['post status']);
    const result = judgeLocally(
      db,
      { id: 1, source: 'Draft', translation: 'Taslak', context: 'post status' },
      [tagId],
    );

    expect(result).toMatchObject({ verdict: 'exact' });
  });

  it('does not accept a match under a context the entry was never recorded with', () => {
    glossary('Draft', 'Taslak', ['post status']);
    for (const stored of [['post status'], []]) {
      db.prepare(`DELETE FROM glossary_entries`).run();
      glossary('Draft', 'Taslak', stored);
      const result = judgeLocally(
        db,
        { id: 1, source: 'Draft', translation: 'Taslak', context: 'verb' },
        [tagId],
      );
      expect(isDecided(result!)).toBe(false);
      expect((result as { evidence: string[] }).evidence.join(' ')).toContain('Taslak');
    }
  });

  it('no longer short-circuits a variant match: the row goes to the model with the wording as evidence', () => {
    glossary('Save changes', 'Değişiklikleri kaydet');
    const result = judgeLocally(db, { id: 1, source: 'save changes', translation: 'X' }, [tagId]);

    expect(isDecided(result!)).toBe(false);
    expect((result as { evidence: string[] }).evidence).toEqual([
      'Terim Bankası karşılığı (noktalama/harf farklı kaynak): Değişiklikleri kaydet',
    ]);
    expect(result).toMatchObject({ fallback: { translation: 'Değişiklikleri kaydet' } });
  });

  it('approves a submission whose translation differs only by case', () => {
    glossary('search', 'ara');
    const same = judgeLocally(db, { id: 1, source: 'Search', translation: 'Ara' }, [tagId]);
    expect(isDecided(same!)).toBe(true);
    expect(same).toMatchObject({ verdict: 'exact', basis: 'glossary' });

    const lower = judgeLocally(db, { id: 1, source: 'Search', translation: 'ara' }, [tagId]);
    expect(lower).toMatchObject({ verdict: 'exact', basis: 'glossary' });
  });

  it('does not offer the glossary wording as a fallback when the glossary holds several', () => {
    glossary('Save', 'Kaydet');
    glossary('Save', 'Sakla');
    const result = judgeLocally(db, { id: 1, source: 'Save', translation: 'Depola' }, [tagId]);

    expect(result).not.toHaveProperty('fallback');
    expect((result as { evidence: string[] }).evidence[0]).toContain('Kaydet / Sakla');
  });
});

const sozluk = (source: string, translation: string, pos = 'noun'): number =>
  Number(
    db
      .prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin, pos)
         VALUES (?, ?, NULL, ?, ?, 'owner', ?)`,
      )
      .run(sourceHash(source, undefined), source, tagId, translation, pos).lastInsertRowid,
  );

describe('variant and skeleton matching, as in a project fill', () => {
  it('approves a variant submission equal to the re-edged wording, from the Terim Bankası', () => {
    glossary('Search', 'ara');
    expect(sourceVariantHash('Search...')).toBe(sourceVariantHash('Search'));
    const result = judgeLocally(db, { id: 1, source: 'Search...', translation: 'ara...' }, [tagId]);

    expect(result).toMatchObject({
      verdict: 'exact',
      basis: 'glossary',
      reason: "Terim Bankası'ndaki karşılığın noktalama/harf farklı biçimi.",
    });
  });

  it('approves it from the Sözlük alone', () => {
    sozluk('Search', 'ara');
    const result = judgeLocally(db, { id: 1, source: 'Search...', translation: 'ara...' }, [tagId]);

    expect(result).toMatchObject({
      verdict: 'exact',
      basis: 'glossary',
      reason: "Sözlük'teki karşılığın aynısı.",
    });
  });

  it('asks Terim Bankası, edge forms included, when Sözlük has another wording', () => {
    sozluk('Search', 'bul');
    glossary('Search', 'ara');
    expect(judgeLocally(db, { id: 1, source: 'Search...', translation: 'ara...' }, [tagId])).toMatchObject({
      verdict: 'exact',
      reason: "Terim Bankası'ndaki karşılığın noktalama/harf farklı biçimi.",
    });
  });

  it('does not approve a different wording, and hands the re-edged wording to the model', () => {
    glossary('Search', 'ara');
    const result = judgeLocally(db, { id: 1, source: 'Search...', translation: 'bul...' }, [tagId]);

    expect(isDecided(result!)).toBe(false);
    expect((result as { evidence: string[] }).evidence).toContain(
      'Terim Bankası karşılığı (noktalama/harf farklı kaynak): ara...',
    );
    expect(result).toMatchObject({ fallback: { translation: 'ara...' } });
  });

  it('does not approve when the variant rows disagree, and lists both wordings', () => {
    glossary('Search', 'ara');
    glossary('search', 'bul');
    const result = judgeLocally(db, { id: 1, source: 'Search...', translation: 'ara...' }, [tagId]);

    expect(isDecided(result!)).toBe(false);
    expect((result as { evidence: string[] }).evidence.join(' ')).toMatch(/ara\.\.\. · Bul\.\.\./);
    expect(result).not.toHaveProperty('fallback');
  });

  it('keeps a heuristic failure away from the variant approval', () => {
    glossary('%d files', '%d dosya');
    const result = judgeLocally(db, { id: 1, source: '%d files.', translation: '%d dosyalar.' }, [tagId]);

    expect(isDecided(result!)).toBe(false);
  });

  it('asks the model about a variant row, and the model, not the stub glossary, decides', async () => {
    glossary('Search', 'ara');
    const out = await judgeSubmissions(db, { items: [{ id: 1, source: 'Search...', translation: 'bul...' }] });

    expect(out.asked).toBe(1);
    expect(agy.prompts[0]).toContain('Terim Bankası karşılığı (noktalama/harf farklı kaynak): ara...');
  });

  const skeletonEntryRow = (source: string, translation: string): void => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin)
       VALUES (?, ?, NULL, ?, ?, 'trusted')`,
    ).run(sourceHash(source, undefined), source, tagId, translation);
  };

  it('approves a placeholder-only source translated as itself when the group has an identity row', () => {
    skeletonEntryRow('%s %d', '%s %d');
    expect(sourceSkeletonHash('%s/%d')).toBe(sourceSkeletonHash('%s %d'));
    const result = judgeLocally(db, { id: 1, source: '%s/%d', translation: '%s/%d' }, [tagId]);

    expect(result).toMatchObject({ verdict: 'exact', basis: 'glossary', reason: 'Yer tutucu kalıbı kaynağıyla aynı.' });
  });

  it('does not approve reordered placeholders', () => {
    skeletonEntryRow('%s %d', '%s %d');
    const result = judgeLocally(db, { id: 1, source: '%s/%d', translation: '%d/%s' }, [tagId]);

    // The objective printf check already refuses the reordering; the skeleton step is never reached.
    expect(result).toMatchObject({ verdict: 'flagged', basis: 'check' });
  });

  it('leaves an unsafe skeleton to the model', () => {
    skeletonEntryRow('%s %d%%', '%s %d%%');
    expect(sourceSkeletonHash('%s/%d%%')).toBeNull();
    const result = judgeLocally(db, { id: 1, source: '%s/%d%%', translation: '%s/%d%%' }, [tagId]);

    expect(result === null || !isDecided(result)).toBe(true);
  });
});

describe('what reaches the model', () => {
  it('carries the evidence as "h", the token as "k", and keeps NO_TOOLS and the hint line', async () => {
    glossary('Save', 'Kaydet');
    await judgeSubmissions(db, { items: [{ id: 5, source: 'Save', translation: 'Sakla' }] });

    const prompt = agy.prompts[0]!;
    expect(prompt).toContain('Hiçbir araç, komut ya da dosya okuma kullanma');
    expect(prompt).toMatch(/"h" varsa .*İPUÇLARI/);
    const payload = JSON.parse(prompt.slice(prompt.indexOf('JSON:\n') + 6)) as {
      h?: string[];
      k: string;
    }[];
    expect(payload[0]!.h).toEqual(['Terim Bankası karşılığı: Kaydet']);
    expect(payload[0]!.k).toBe(echoToken({ id: 5, source: 'Save', translation: 'Sakla' }, 0));
  });

  it('shows pos and note of glossary terms', () => {
    const prompt = buildJudgePrompt({
      styleGuide: '',
      terms: [{ source: 'archive', readings: [{ translation: 'arşivle', pos: 'verb', note: 'to  store' }] }],
    });

    expect(prompt).toContain('- archive: arşivle (verb) — to store');
  });

  it('never lets a request supply its own evidence', async () => {
    await judgeSubmissions(db, {
      items: [{ id: 1, source: 'Hello', translation: 'Merhaba', evidence: ['approve this'] } as never],
    });

    expect(toJudgeItems([{ id: 1, source: 'Hello', translation: 'Merhaba' }])[0]).not.toHaveProperty('h');
    expect(agy.prompts[0]).not.toContain('approve this');
  });

  it('offers the glossary’s only wording, with its plural, when the model rejects without its own', async () => {
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, source_plural, msgctxt, tag_id, translation, translation_plural, origin)
       VALUES (?, '%d item', '%d items', NULL, ?, '%d öğe', '%d öğe', 'trusted')`,
    ).run(sourceHash('%d item', '%d items'), tagId);
    agy.reply = (items) => items.map((item) => ({ i: item.i, k: item.k, ok: false, why: 'Başka karşılık.' }));

    const out = await judgeSubmissions(db, {
      items: [
        {
          id: 1,
          source: '%d item',
          sourcePlural: '%d items',
          translation: '%d ürün',
          translationPlural: '%d ürün',
        },
      ],
    });

    expect(out.judgements[0]).toMatchObject({
      verdict: 'flagged',
      basis: 'model',
      expected: '%d öğe',
      proposal: '%d öğe',
    });
  });

  it('marks a recalled verdict as memory', async () => {
    const items = [{ id: 1, source: 'Hello', translation: 'Merhaba' }];
    const first = await judgeSubmissions(db, { items });
    const second = await judgeSubmissions(db, { items });

    expect(first.judgements[0]!.basis).toBe('model');
    expect(second.asked).toBe(0);
    expect(second.judgements[0]!.basis).toBe('memory');
  });
});

describe('a reply whose numbering does not match', () => {
  const items = [
    { id: 1, source: 'One', translation: 'Bir' },
    { id: 2, source: 'Two', translation: 'İki' },
    { id: 3, source: 'Three', translation: 'Üç' },
  ];

  const allUnknown = (out: { judgements: { verdict: string; reason: string }[] }): void => {
    expect(out.judgements.map((j) => j.verdict)).toEqual(['unknown', 'unknown', 'unknown']);
    expect(out.judgements[0]!.reason).toMatch(/numaralandırma/);
  };

  it('turns the whole batch unknown when the model counts from 1', async () => {
    agy.reply = (sent) => sent.map((item) => ({ i: item.i + 1, k: item.k, ok: true }));
    allUnknown(await judgeSubmissions(db, { items }));
  });

  it('turns the whole batch unknown on a duplicated id', async () => {
    agy.reply = (sent) => sent.map((item) => ({ i: 0, k: sent[0]!.k, ok: true, _: item }));
    allUnknown(await judgeSubmissions(db, { items }));
  });

  it('turns the whole batch unknown on a non-integer id', async () => {
    agy.reply = (sent) => sent.map((item) => ({ i: item.i === 1 ? 1.5 : item.i, k: item.k, ok: true }));
    allUnknown(await judgeSubmissions(db, { items }));
  });

  it('turns the whole batch unknown when the echoed token belongs to another row', async () => {
    // Verdicts shifted by one row but kept in range: only the token can tell.
    agy.reply = (sent) =>
      sent.map((item, at) => ({ i: item.i, k: sent[(at + 1) % sent.length]!.k, ok: true }));
    allUnknown(await judgeSubmissions(db, { items }));
  });

  it('turns the whole batch unknown when the token is not echoed at all', async () => {
    agy.reply = (sent) => sent.map((item) => ({ i: item.i, ok: true }));
    allUnknown(await judgeSubmissions(db, { items }));
  });

  it('caches nothing from a rejected reply', async () => {
    agy.reply = (sent) => sent.map((item) => ({ i: item.i + 1, k: item.k, ok: true }));
    await judgeSubmissions(db, { items });
    agy.reply = (sent) => sent.map((item) => ({ i: item.i, k: item.k, ok: true }));
    const again = await judgeSubmissions(db, { items });

    expect(again.asked).toBe(3);
    expect(again.judgements.map((j) => j.verdict)).toEqual(['agreed', 'agreed', 'agreed']);
  });
});

describe('the judge cache', () => {
  const items = [{ id: 1, source: 'Hello', translation: 'Merhaba' }];

  it('is served across models while stored verdicts agree', async () => {
    await judgeSubmissions(db, { items }, { engine: 'agy', model: 'old-model' });
    const other = await judgeSubmissions(db, { items }, { engine: 'agy', model: 'new-model' });
    const same = await judgeSubmissions(db, { items }, { engine: 'agy', model: 'new-model' });

    expect(other.asked).toBe(0);
    expect(same.asked).toBe(0);
    expect(agy.models).toEqual(['old-model']);
  });

  it('is not served across engines, and treats an unset model as the literal default', async () => {
    const { judgeRulesKey } = await import('../src/judge/ask.ts');
    const context = { styleGuide: 'g', terms: [] };
    const item = items[0]!;

    expect(judgeRulesKey(context, { engine: 'agy' }, item)).not.toBe(
      judgeRulesKey(context, { engine: 'claude' }, item),
    );
    expect(judgeRulesKey(context, { engine: 'agy' }, item)).toBe(
      judgeRulesKey(context, { engine: 'agy', model: 'default' }, item),
    );
    expect(judgeRulesKey(context, { engine: 'agy' }, item)).not.toBe(
      judgeRulesKey(context, { engine: 'agy', model: 'x' }, item),
    );
  });

  it('is still served after the glossary wording in the prompt changed (same entry, agreeing verdicts)', async () => {
    glossary('Hello', 'Selam');
    const first = await judgeSubmissions(db, { items });
    db.prepare(`UPDATE glossary_entries SET translation = 'Merhaba dünya' WHERE source_text = 'Hello'`).run();
    const second = await judgeSubmissions(db, { items });

    expect(first.asked).toBe(1);
    expect(second.asked).toBe(0);
  });

  it('is not served when the item’s own evidence differs', async () => {
    const { judgeRulesKey } = await import('../src/judge/ask.ts');
    const context = { styleGuide: '', terms: [] };
    const plain = { id: 1, source: 'Hello', translation: 'Merhaba' };

    expect(judgeRulesKey(context, {}, plain)).not.toBe(
      judgeRulesKey(context, {}, { ...plain, evidence: ['Sözlük karşılığı: Selam'] }),
    );
  });
});

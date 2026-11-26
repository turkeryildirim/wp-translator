import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { proposeTranslations } from '../src/server/propose.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { rememberTranslations, type TranslationMemoryScope } from '../src/ai/translationMemory.ts';
import { styleGuideFor } from '../src/server/tags.ts';
import type { ResponseItem, TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

let db: Db;
let tagId: number;

/** A provider that answers from a table, and records what it was asked. */
const saying = (answers: Record<string, { t: string; tp?: string }>) => {
  const asked: string[] = [];
  const provider: TranslationProvider = {
    name: 'test',
    translate: (request: TranslationRequest): Promise<ResponseItem[]> => {
      for (const item of request.items) asked.push(item.s);
      return Promise.resolve(
        request.items.flatMap((item) => {
          const answer = answers[item.s];
          return answer ? [{ i: item.i, t: answer.t, ...(answer.tp ? { tp: answer.tp } : {}) }] : [];
        }),
      );
    },
  };
  return { provider, asked };
};

/** The scope a proposal runs under with the `saying` provider: it is part of the cache key. */
const scopeOf = (terms: TranslationMemoryScope['context']['terms'] = []): TranslationMemoryScope => ({
  context: { styleGuide: styleGuideFor(db, 0), terms },
  provider: 'test',
  model: null,
});

const refusing = (message: string): TranslationProvider => ({
  name: 'test',
  translate: () => Promise.reject(new Error(message)),
});

beforeEach(() => {
  db = openDb(':memory:');
  tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
});

const glossary = (source: string, translation: string, plural?: string): void => {
  db.prepare(
    `INSERT INTO glossary_entries
       (source_hash, source_text, source_plural, msgctxt, tag_id, translation, translation_plural, origin)
     VALUES (?, ?, ?, NULL, ?, ?, ?, 'trusted')`,
  ).run(sourceHash(source, undefined), source, null, tagId, translation, plural ?? null);
};

describe('proposing a translation for a string nobody has translated', () => {
  it('uses the glossary without asking, because a human approved it upstream', async () => {
    glossary('Save', 'Kaydet');
    const { provider, asked } = saying({});

    const result = await proposeTranslations(
      db,
      { items: [{ id: 1, source: 'Save' }] },
      { provider },
    );

    expect(result.proposals[0]).toMatchObject({ id: 1, translation: 'Kaydet', from: 'glossary' });
    expect(result.asked).toBe(0);
    expect(asked).toEqual([]);
  });

  it('will not use the glossary when it holds two wordings', async () => {
    // Picking one of two on the owner's behalf is the thing the glossary screen
    // exists to avoid; the model answers instead and the row says so.
    glossary('Item', 'Öge');
    glossary('Item', 'Ürün');
    const { provider } = saying({ Item: { t: 'Öge' } });

    const result = await proposeTranslations(db, { items: [{ id: 1, source: 'Item' }] }, { provider });

    expect(result.proposals[0]!.from).toBe('model');
  });

  it('serves a repeat from what the model already said', async () => {
    rememberTranslations(
      db,
      [{ i: 0, s: 'Delete' }],
      [{ i: 0, t: 'Sil' }],
      scopeOf(),
    );
    const { provider, asked } = saying({});

    const result = await proposeTranslations(db, { items: [{ id: 9, source: 'Delete' }] }, { provider });

    expect(result.proposals[0]).toMatchObject({ id: 9, translation: 'Sil', from: 'memory' });
    expect(result.reused).toBe(1);
    expect(asked).toEqual([]);
  });

  it('puts the string’s own whitespace back on a remembered answer', async () => {
    // The store holds the words alone, so ` Save ` and `Save` share one entry and
    // each gets its own shape back. A trailing space is what the checks compare.
    rememberTranslations(db, [{ i: 0, s: 'Save' }], [{ i: 0, t: 'Kaydet' }], scopeOf());
    const { provider } = saying({});

    const result = await proposeTranslations(db, { items: [{ id: 1, source: ' Save ' }] }, { provider });

    expect(result.proposals[0]!.translation).toBe(' Kaydet ');
  });

  it('offers nothing when the checks refuse the wording, and says which rule', async () => {
    // A proposal is applied to a live row on one click, so it passes the same
    // checks as anything else this tool writes.
    const { provider } = saying({ 'Use %1$s and %2$s': { t: 'Yalnızca %s kullan' } });

    const result = await proposeTranslations(
      db,
      { items: [{ id: 1, source: 'Use %1$s and %2$s' }] },
      { provider },
    );

    expect(result.proposals[0]).not.toHaveProperty('translation');
    expect(result.proposals[0]!.reason).toMatch(/placeholder/i);
  });

  it('takes both halves of a plural source', async () => {
    const { provider } = saying({ '%s item': { t: '%s öge', tp: '%s öge' } });

    const result = await proposeTranslations(
      db,
      { items: [{ id: 1, source: '%s item', sourcePlural: '%s items' }] },
      { provider },
    );

    expect(result.proposals[0]).toMatchObject({ translation: '%s öge', translationPlural: '%s öge' });
  });

  it('refuses a plural source answered with one form only', async () => {
    // Saving that would fill the singular and empty the plural.
    const { provider } = saying({ '%s item': { t: '%s öge' } });

    const result = await proposeTranslations(
      db,
      { items: [{ id: 1, source: '%s item', sourcePlural: '%s items' }] },
      { provider },
    );

    expect(result.proposals[0]).not.toHaveProperty('translation');
    expect(result.proposals[0]!.reason).toMatch(/plural/i);
  });

  it('fails loudly, and logs it, when the provider cannot be reached', async () => {
    // A swallowed failure came back as "no match found", which the page showed as
    // though the model had looked and found nothing. It has to be an error the
    // job can carry to the panel, and it has to reach system_logs (AGENTS.md §4).
    glossary('Save', 'Kaydet');

    await expect(
      proposeTranslations(
        db,
        { projectPath: 'wp-plugins/x', items: [{ id: 1, source: 'Save' }, { id: 2, source: 'Cancel' }] },
        { provider: refusing('opencode did not answer within 240s'), model: 'm1' },
      ),
    ).rejects.toThrow(/opencode did not answer within 240s/);

    const logs = listSystemLogs(db).entries;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ level: 'error', category: 'propose' });
    expect(logs[0]!.message).toMatch(/test\/m1/);
    expect(logs[0]!.message).toMatch(/wp-plugins\/x/);
  });

  it('answers for every id it was given, in order', async () => {
    const { provider } = saying({ One: { t: 'Bir' } });

    const result = await proposeTranslations(
      db,
      { items: [{ id: 5, source: 'One' }, { id: 6, source: 'Two' }, { id: 7, source: 'Three' }] },
      { provider },
    );

    expect(result.proposals.map((p) => p.id)).toEqual([5, 6, 7]);
  });
});

describe('developer notes reach the model', () => {
  const capturing = () => {
    const seen: { s: string; n?: string | undefined }[] = [];
    const provider: TranslationProvider = {
      name: 'test',
      translate: (request: TranslationRequest): Promise<ResponseItem[]> => {
        for (const item of request.items) seen.push({ s: item.s, n: item.n });
        return Promise.resolve(request.items.map((item) => ({ i: item.i, t: 'Çeviri' })));
      },
    };
    return { provider, seen };
  };

  it('sends comments as the note, collapsed and capped like a translate run', async () => {
    const { provider, seen } = capturing();
    await proposeTranslations(
      db,
      { items: [{ id: 1, source: 'Order', comments: 'Noun:\n  a purchase, not a sequence' }] },
      { provider },
    );
    expect(seen).toEqual([{ s: 'Order', n: 'Noun: a purchase, not a sequence' }]);
  });

  it('stays backward compatible: no comments, no note; a non-string is ignored', async () => {
    const { provider, seen } = capturing();
    await proposeTranslations(
      db,
      { items: [{ id: 1, source: 'A' }, { id: 2, source: 'B', comments: 42 as unknown as string }] },
      { provider },
    );
    expect(seen).toEqual([{ s: 'A', n: undefined }, { s: 'B', n: undefined }]);
  });
});

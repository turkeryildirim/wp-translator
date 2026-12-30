import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { resolvePendingSubmissions } from '../src/server/resolvePending.ts';
import type { TranslationProvider } from '../src/translate/types.ts';
import { sameWording } from '../src/text/wording.ts';

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
});

const provider = (answer: string, calls: string[]): TranslationProvider => ({
  name: 'test',
  translate: (request) => {
    calls.push(...request.items.map((item) => item.s));
    return Promise.resolve(request.items.map((item) => ({ i: item.i, t: answer })));
  },
});

describe('resolvePendingSubmissions', () => {
  it('keeps ordinary sentence casing insensitive but protects brands, URLs and placeholders', () => {
    expect(sameWording('Hello', 'hello')).toBe(true);
    expect(sameWording('WordPress', 'wordpress')).toBe(false);
    expect(sameWording('See https://example.test/Path', 'see https://example.test/path')).toBe(false);
    expect(sameWording('%1$s Hello', '%1$s hello')).toBe(true);
    expect(sameWording('%s Hello', '%1$s hello')).toBe(false);
  });

  it('uses a local Sözlük match without asking the provider', async () => {
    const tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos)
       VALUES (?, ?, ?, ?, 'owner', 'noun')`,
    ).run(sourceHash('Hello'), 'Hello', tagId, 'Merhaba');
    const calls: string[] = [];

    const result = await resolvePendingSubmissions(db, {
      projectPath: 'wp-plugins/example/dev',
      items: [{ id: 1, source: 'Hello', translation: 'merhaba' }],
    }, { engine: 'agy', provider: provider('başka', calls) });

    expect(calls).toEqual([]);
    expect(result.judgements[0]).toMatchObject({ verdict: 'exact', basis: 'glossary' });
  });

  it('uses the same case-insensitive comparison for a model proposal', async () => {
    const calls: string[] = [];
    const result = await resolvePendingSubmissions(db, {
      projectPath: 'wp-plugins/example/dev',
      items: [{ id: 2, source: 'Hello', translation: 'merhaba' }],
    }, { engine: 'agy', provider: provider('MERHABA', calls) });

    expect(calls).toEqual(['Hello']);
    expect(result.judgements[0]).toMatchObject({ verdict: 'agreed', basis: 'model' });
  });

  it('passes lanes through to the proposal requests', async () => {
    let out = 0;
    let peak = 0;
    const slow: TranslationProvider = {
      name: 'test',
      translate: async (request) => {
        peak = Math.max(peak, ++out);
        await new Promise((resolve) => setTimeout(resolve, 20));
        out -= 1;
        return request.items.map((item) => ({ i: item.i, t: 'x' }));
      },
    };
    // Three batches of the default 25 strings.
    const items = Array.from({ length: 60 }, (_, n) => ({ id: n + 1, source: `S ${n}`, translation: 'y' }));

    await resolvePendingSubmissions(db, { projectPath: 'wp-plugins/example/dev', items }, { provider: slow, lanes: 2, staggerMs: 0 });

    expect(peak).toBe(2);
  });

  it('returns a differing proposal for the worker-specific update policy', async () => {
    const result = await resolvePendingSubmissions(db, {
      projectPath: 'wp-plugins/example/dev',
      items: [{ id: 3, source: 'Hello', translation: 'selam' }],
    }, { engine: 'agy', provider: provider('Merhaba', []) });

    expect(result.judgements[0]).toMatchObject({ verdict: 'flagged', proposal: 'Merhaba' });
    expect(result.proposals.get(3)).toMatchObject({ translation: 'Merhaba', from: 'model' });
  });
});

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { rememberTranslations, splitByMemory, type TranslationMemoryScope } from '../src/ai/translationMemory.ts';
import type { Term } from '../src/glossary/terminology.ts';
import type { RequestItem } from '../src/translate/types.ts';

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
});

const plugin: Term = { source: 'plugin', readings: [{ translation: 'eklenti', pos: 'noun' }] };
const theme: Term = { source: 'theme', readings: [{ translation: 'tema', pos: 'noun' }] };

const scope = (over: Partial<TranslationMemoryScope> & { terms?: Term[]; guide?: string } = {}): TranslationMemoryScope => ({
  context: { styleGuide: over.guide ?? 'guide', terms: over.terms ?? [plugin] },
  provider: over.provider ?? 'claude',
  model: over.model === undefined ? 'm1' : over.model,
});

const item = (over: Partial<RequestItem> = {}): RequestItem => ({ i: 0, s: 'Manage plugins', ...over });

const store = (s: TranslationMemoryScope, it: RequestItem = item(), t = 'Eklentileri yönet'): void =>
  rememberTranslations(db, [it], [{ i: 0, t }], s);

const hits = (s: TranslationMemoryScope, it: RequestItem = item()): boolean =>
  splitByMemory(db, [it], s).known.size === 1;

describe('what scopes a cached translation', () => {
  it('serves the same question under the same scope', () => {
    store(scope());
    expect(hits(scope())).toBe(true);
  });

  it('serves an answer given by another model or engine (the same entry, any rules)', () => {
    store(scope());
    expect(hits(scope({ model: 'm2' }))).toBe(true);
    expect(hits(scope({ provider: 'codex' }))).toBe(true);
  });

  it('serves it across an unset model too, and marks the lowest-id row used', () => {
    store(scope({ model: null }));
    expect(hits(scope({ model: null }))).toBe(true);
    expect(hits(scope({ model: 'm1' }))).toBe(true);
    const row = db.prepare(`SELECT uses AS n FROM ai_memory ORDER BY id LIMIT 1`).get() as { n: number };
    expect(row.n).toBeGreaterThan(1);
  });

  it('serves an answer across style guides while the stored answers agree', () => {
    store(scope());
    expect(hits(scope({ guide: 'another' }))).toBe(true);
  });

  it('retires the stored answers only when they disagree, under whatever rules', () => {
    store(scope(), item(), 'Eklentileri yönet');
    store(scope({ guide: 'another' }), item(), 'Eklentileri yönetin');
    expect(hits(scope({ guide: 'a third' }))).toBe(false);
    // Its own exact row still answers.
    expect(hits(scope())).toBe(true);
  });

  it('serves an answer when a term occurring in the item changed, unless answers disagree', () => {
    store(scope());
    const changed: Term = { source: 'plugin', readings: [{ translation: 'uzantı', pos: 'noun' }] };
    expect(hits(scope({ terms: [changed] }))).toBe(true);
    expect(hits(scope({ terms: [] }))).toBe(true);

    store(scope({ terms: [changed] }), item(), 'Uzantıları yönet');
    expect(hits(scope({ terms: [], guide: 'new' }))).toBe(false);
  });

  it('serves a plural only when every stored row agrees on both forms', () => {
    const plural = item({ s: 'One plugin', p: '%d plugins' });
    rememberTranslations(db, [plural], [{ i: 0, t: 'Bir eklenti', tp: '%d eklenti' }], scope());
    expect(hits(scope({ guide: 'other' }), plural)).toBe(true);

    rememberTranslations(db, [plural], [{ i: 0, t: 'Bir eklenti', tp: '%d uzantı' }], scope({ guide: 'x' }));
    expect(hits(scope({ guide: 'y' }), plural)).toBe(false);
  });

  it('is not disturbed by terms that do not occur in the item', () => {
    // Batches differ in what else they carry; the same string must still hit.
    store(scope());
    expect(hits(scope({ terms: [plugin, theme] }))).toBe(true);
  });

  it('finds an inflected term as occurring in the item', () => {
    store(scope({ terms: [] }));
    // Another scope now, but the stored answer is the only one and is reused.
    expect(hits(scope({ terms: [plugin] }))).toBe(true);
  });

  it('includes the developer note in the question', () => {
    store(scope(), item({ n: 'a note' }));
    expect(hits(scope(), item({ n: 'a note' }))).toBe(true);
    expect(hits(scope(), item({ n: 'another note' }))).toBe(false);
    expect(hits(scope(), item())).toBe(false);
  });

  it('does not depend on the project, which is not part of the scope', () => {
    store(scope());
    // Same scope object shape, nothing project-related to vary: a second
    // "project" asking the same string is served.
    expect(hits({ ...scope(), context: { ...scope().context, project: { name: 'other' } } })).toBe(true);
  });

  it('still stores only answers that pass the quality checks and re-asks a plural without tp', () => {
    rememberTranslations(db, [item({ s: 'Save %s' })], [{ i: 0, t: 'Kaydet' }], scope());
    expect(hits(scope(), item({ s: 'Save %s' }))).toBe(false);

    const plural = item({ s: 'One plugin', p: '%d plugins' });
    rememberTranslations(db, [plural], [{ i: 0, t: 'Bir eklenti' }], scope());
    expect(hits(scope(), plural)).toBe(false);
  });
});

describe('the prompt template is part of the exact scope only', () => {
  it('still serves the answer through the any-rules fallback when its text changes', async () => {
    const saved = openDb(':memory:');
    const load = async (template: string) => {
      vi.resetModules();
      vi.doMock('../src/translate/prompt.ts', () => ({ PROMPT_TEMPLATE: template }));
      return import('../src/ai/translationMemory.ts');
    };
    const first = await load('template one');
    first.rememberTranslations(saved, [item()], [{ i: 0, t: 'Eklentileri yönet' }], scope());
    expect(first.splitByMemory(saved, [item()], scope()).known.size).toBe(1);

    const second = await load('template two');
    expect(second.splitByMemory(saved, [item()], scope()).known.size).toBe(1);
    vi.doUnmock('../src/translate/prompt.ts');
    vi.resetModules();
  });
});

/**
 * The queue's look-ahead (`src/wporg/queuePrewarm.ts`), with the real judging and
 * proposal path, a controlled model and a stubbed translate.wordpress.org.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { rememberTranslations } from '../src/ai/translationMemory.ts';
import { styleGuideFor } from '../src/server/tags.ts';
import { listQueueActions } from '../src/wporg/queueActions.ts';
import { queueWorkerManager, type QueueWorkerConfig } from '../src/wporg/queueWorker.ts';
import type { ResponseItem, TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

const ORIGIN = 'https://translate.wordpress.org';

interface Row {
  id: number;
  source: string;
  translation?: string;
}

/** Sources are prefixed so that a question names the target it came from. */
const row = (id: number, source: string, translation = `TR ${source}`): Row => ({ id, source, translation });

const queuePage = (rows: Row[]): string =>
  `<table>${rows
    .map(
      (r) => `<tr class="preview status-waiting" row="${r.id + 1000}-${r.id}">
        <td class="original"><span class="original-text">${r.source}</span></td>
        <td class="translation"><span class="translation-text">${r.translation}</span></td>
        <td><button class="approve" data-nonce="a${r.id}">+</button><button class="reject" data-nonce="r${r.id}">-</button></td></tr>
      <tr class="editor" row="${r.id + 1000}-${r.id}"><td><button class="translation-actions__save" data-nonce="s${r.id}">Save</button></td></tr>`,
    )
    .join('')}</table>`;

interface Site {
  /** One dev waiting queue per slug, in run order. */
  queues: Record<string, Row[]>;
  /** Overrides a queue page; `n` counts the fetches of that queue from 1. */
  page?: (slug: string, n: number) => Response | Promise<Response> | Row[] | undefined;
  post?: (id: number) => Response | undefined;
}

let db: Db;
let posts: number[];
/** The slug of every queue page fetched, in order. */
let pageReads: string[];

const reads = (slug: string): number => pageReads.filter((s) => s === slug).length;

const stubSite = (site: Site): void => {
  const gone = new Set<number>();
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = (text: string): Promise<Response> => Promise.resolve(new Response(text));
    if (init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      const id = Number(body.get('translation_id'));
      posts.push(id);
      const forced = site.post?.(id);
      if (forced) return Promise.resolve(forced);
      gone.add(id);
      return answer(`<tr class="preview status-${body.get('status')}" row="1-${id}"></tr>`);
    }
    if (url.includes('strings-waiting-and-fuzzy')) {
      return answer(
        Object.keys(site.queues)
          .map(
            (slug) =>
              `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-plugins/${slug}/">${slug}</a></div></div>`,
          )
          .join(''),
      );
    }
    const locale = /\/locale\/tr\/default\/wp-plugins\/([^/]+)\//.exec(url);
    if (locale) {
      return answer(`<table><tr><td class="set-name"><a href="/projects/wp-plugins/${locale[1]}/dev/tr/default/">Dev</a></td>
        <td class="stats fuzzy">0</td><td class="stats waiting">2</td></tr></table>`);
    }
    const slug = /\/projects\/wp-plugins\/([^/]+)\//.exec(url)![1]!;
    pageReads.push(slug);
    const forced = site.page?.(slug, reads(slug));
    if (forced instanceof Response || forced instanceof Promise) return Promise.resolve(forced);
    return answer(queuePage((forced ?? site.queues[slug]!).filter((r) => !gone.has(r.id))));
  });
};

interface Call {
  sources: string[];
  signal: AbortSignal | undefined;
}

/**
 * A model that answers `TR <source>` (nonsense, refused by the checks, for a
 * source with a placeholder marked `BAD`). `hold` keeps a request open until the
 * returned promise resolves, or until it is aborted.
 */
const model = (hold?: (sources: string[]) => Promise<unknown> | undefined) => {
  const calls: Call[] = [];
  let open = 0;
  let most = 0;
  const provider: TranslationProvider = {
    name: 'claude',
    async translate(request: TranslationRequest, signal?: AbortSignal): Promise<ResponseItem[]> {
      const sources = request.items.map((item) => item.s);
      calls.push({ sources, signal });
      most = Math.max(most, ++open);
      try {
        const held = hold?.(sources);
        if (held) {
          await new Promise((resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            held.then(resolve, reject);
          });
        }
        return request.items.map((item) => ({ i: item.i, t: item.s.includes('BAD') ? 'bozuk' : `TR ${item.s}` }));
      } finally {
        open -= 1;
      }
    },
  };
  return {
    provider,
    calls,
    asked: (): string[] => calls.flatMap((c) => c.sources).sort(),
    order: (): string[] => calls.flatMap((c) => c.sources),
    most: (): number => most,
    open: (): number => open,
  };
};

const gate = (): { wait: Promise<void>; release: () => void } => {
  let release: () => void = () => undefined;
  const wait = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { wait, release };
};

const never = new Promise<never>(() => undefined);

const turns = async (n = 20): Promise<void> => {
  for (let i = 0; i < n; i++) await new Promise((resolve) => setImmediate(resolve));
};

const setLanes = (lanes: number): void => {
  db.prepare(`UPDATE ai_agents SET lanes = ? WHERE id = 'claude'`).run(lanes);
};

const config: QueueWorkerConfig = {
  engine: 'claude',
  family: 'plugin',
  pauseMs: 0,
  staggerMs: 0,
  cooldownMs: 1,
  mode: 'apply',
};

const start = (provider: TranslationProvider, extra: QueueWorkerConfig = {}): void => {
  queueWorkerManager.start(db, { ...config, ...extra }, provider);
};

const finish = async () => {
  await queueWorkerManager.whenIdle();
  return queueWorkerManager.getState();
};

const audit = () => listQueueActions(db, { limit: 200 }).rows.sort((a, b) => a.translationId - b.translationId);
const audited = (): [number, string, string | null][] => audit().map((r) => [r.translationId, r.action, r.basis]);
const queueLogs = (level: 'warn' | 'error') => listSystemLogs(db, { category: 'queue_worker', level }).entries;
const proposeLogs = () => listSystemLogs(db, { category: 'propose', level: 'info' }).entries;
const subStatusOf = (slug: string): string =>
  (
    db.prepare(`SELECT status FROM pipeline_subprojects WHERE project_path LIKE ?`).get(`%/${slug}/%`) as {
      status: string;
    }
  ).status;

beforeEach(() => {
  db = openDb(':memory:');
  setAppSetting(db, 'wporg_cookie', 'real_cookie');
  db.exec(`UPDATE ai_agents SET command = '/nonexistent/' || id`);
  setLanes(5);
  posts = [];
  pageReads = [];
});

afterEach(async () => {
  queueWorkerManager.stop();
  await queueWorkerManager.whenIdle();
  vi.unstubAllGlobals();
});

/** `count` targets `p0`…, each with one row of its own. */
const targets = (count: number): Record<string, Row[]> =>
  Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, [row(i + 1, `S${i}`)]]));

describe('looking ahead', () => {
  it('asks for later targets without posting, auditing, counting or touching their progress', async () => {
    const first = gate();
    const stub = model((sources) => (sources.includes('S0') ? first.wait : undefined));
    stubSite({ queues: targets(3) });
    start(stub.provider);

    await vi.waitFor(() => expect(queueWorkerManager.getState().prepared).toBe(2));
    expect(stub.asked()).toEqual(['S0', 'S1', 'S2']);
    expect(posts).toEqual([]);
    expect(audit()).toEqual([]);
    expect(proposeLogs()).toEqual([]);
    expect(queueWorkerManager.getState()).toMatchObject({ rowsProcessed: 0, rowsTotal: 1, workers: { busy: 1, total: 5 } });
    expect([subStatusOf('p1'), subStatusOf('p2')]).toEqual(['queued', 'queued']);

    first.release();
    const state = await finish();
    expect(state).toMatchObject({ phase: 'done', approved: 3, prepared: 0, workers: { busy: 0, total: 5 } });
    expect(stub.asked()).toEqual(['S0', 'S1', 'S2']);
  });

  it('keeps more than two workers busy, never more than the lanes, and stops four targets ahead', async () => {
    setLanes(3);
    const held = gate();
    const stub = model(() => held.wait);
    stubSite({ queues: targets(7) });
    start(stub.provider);

    await vi.waitFor(() => expect(stub.open()).toBe(3));
    await turns();
    expect(queueWorkerManager.getState().workers).toEqual({ busy: 3, total: 3 });
    expect([4, 5, 6].map((i) => reads(`p${i}`))).toEqual([0, 0, 0]);
    expect(reads('p3')).toBe(1);

    held.release();
    expect(await finish()).toMatchObject({ phase: 'done', approved: 7 });
    expect(stub.most()).toBe(3);
    expect(stub.asked()).toEqual(['S0', 'S1', 'S2', 'S3', 'S4', 'S5', 'S6']);
  });

  it('gives a free slot to the walk before any target prepared ahead', async () => {
    setLanes(1);
    const first = gate();
    const stub = model((sources) => (sources.includes('S0') ? first.wait : undefined));
    stubSite({
      queues: targets(3),
      // A row arrives between the look-ahead's read and the walk's.
      page: (slug, n) => (slug === 'p0' && n > 1 ? [row(1, 'S0'), row(9, 'NEW')] : undefined),
    });
    start(stub.provider, { mode: 'dry_run' });

    await vi.waitFor(() => expect([reads('p0') >= 2, reads('p2') >= 1]).toEqual([true, true]));
    await turns();
    first.release();
    await finish();

    expect(stub.order()).toEqual(['S0', 'NEW', 'S1', 'S2']);
    expect(stub.most()).toBe(1);
  });

  it('walks a target once its pages are read, while later ones are still being asked', async () => {
    const later = gate();
    const stub = model((sources) => (sources.includes('S0') ? undefined : later.wait));
    stubSite({ queues: targets(3) });
    start(stub.provider);

    await vi.waitFor(() => expect(posts).toEqual([1]));
    later.release();
    expect(await finish()).toMatchObject({ phase: 'done', approved: 3 });
  });

  it('does not walk a target before all its pages are read', async () => {
    const second = gate();
    const pager = `<div class="paging"><a class="next" href="${ORIGIN}/projects/wp-plugins/p0/dev/tr/default/?page=2">Next</a></div>`;
    const stub = model();
    stubSite({
      queues: { p0: [row(1, 'One'), row(2, 'Two')] },
      page: (_slug, n) => {
        // Reads 1 and 2 are the look-ahead's; the walk's come after them.
        const first = (): Response => new Response(queuePage([row(1, 'One')]) + pager);
        const last = (): Response => new Response(queuePage([row(2, 'Two')]));
        if (n === 2) return second.wait.then(last);
        return n % 2 === 1 ? first() : last();
      },
    });
    start(stub.provider, { mode: 'dry_run' });

    await vi.waitFor(() => expect(reads('p0')).toBe(2));
    await turns();
    expect(reads('p0')).toBe(2);
    expect(queueWorkerManager.getState()).toMatchObject({ running: true, rowsTotal: 0 });
    expect(stub.calls).toEqual([]);

    second.release();
    expect(await finish()).toMatchObject({ phase: 'done', rowsProcessed: 2 });
    expect(reads('p0')).toBe(4);
  });

  it('pays each question once, a refused one once per target, and reports them as without it', async () => {
    const queues = {
      p0: [row(1, 'Save'), row(2, 'Shared'), row(3, 'BAD %s')],
      p1: [row(4, 'Shared'), row(5, 'BAD %s'), row(6, 'Other', 'Yanlış')],
    };
    const stub = model();
    stubSite({ queues });
    start(stub.provider, { mode: 'dry_run' });

    expect(await finish()).toMatchObject({ phase: 'done', approved: 3, rejected: 1, skipped: 2 });
    // A refused answer is in no memory, so the next target asks again, as without the look-ahead;
    // each time it is sent back once for a correction.
    expect(stub.asked()).toEqual(['BAD %s', 'BAD %s', 'BAD %s', 'BAD %s', 'Other', 'Save', 'Shared']);
    expect(posts).toEqual([]);
    expect(audited()).toEqual([
      [1, 'candidate_approve', 'model'],
      [2, 'candidate_approve', 'model'],
      [3, 'skipped', 'model'],
      [4, 'candidate_approve', 'memory'],
      [5, 'skipped', 'model'],
      [6, 'candidate_reject', 'model'],
    ]);
    const logged = proposeLogs().map((e) => JSON.parse(e.details!) as { unitId: number; origin: string });
    expect(logged.map((d) => [d.unitId, d.origin]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([
      [1, 'model'],
      [2, 'model'],
      // Unit 4 is settled by the AI memory before any proposal, as without the look-ahead.
      [6, 'model'],
    ]);
  });

  it('decides what is live when it acts: a vanished row is left alone, a new one is asked', async () => {
    const stub = model();
    stubSite({
      queues: { p0: [row(1, 'Gone'), row(2, 'Stays')] },
      page: (_slug, n) => (n > 1 ? [row(2, 'Stays'), row(3, 'Appeared')] : undefined),
    });
    start(stub.provider, { mode: 'dry_run' });

    expect(await finish()).toMatchObject({ phase: 'done', rowsProcessed: 2 });
    expect(audited()).toEqual([
      [2, 'candidate_approve', 'model'],
      [3, 'candidate_approve', 'model'],
    ]);
    expect(stub.asked()).toEqual(['Appeared', 'Gone', 'Stays']);
  });

  it('warns about a page it cannot read ahead and leaves the target to the walk', async () => {
    const stub = model();
    stubSite({
      queues: targets(2),
      page: (slug, n) => (slug === 'p1' && n === 1 ? new Response('x', { status: 500 }) : undefined),
    });
    start(stub.provider);

    expect(await finish()).toMatchObject({ phase: 'done', approved: 2 });
    expect(queueLogs('warn').map((e) => e.message)).toEqual([expect.stringContaining('p1: kuyruk sayfaları önceden okunamadı')]);
    expect(queueLogs('error')).toEqual([]);
  });

  it('completes with a single lane', async () => {
    setLanes(1);
    const stub = model();
    stubSite({ queues: targets(6) });
    start(stub.provider);

    expect(await finish()).toMatchObject({ phase: 'done', approved: 6 });
    expect(stub.most()).toBe(1);
    expect(stub.asked()).toHaveLength(6);
  });
});

/**
 * The look-ahead changes timing only: each of these is what a run without it
 * decides. `guides` gives each target's project its own style guide.
 */
describe('decisions are those of a run without the look-ahead', () => {
  const projects = (count: number): string[] =>
    Array.from({ length: count }, (_, i) => {
      const path = `wp-plugins/p${i}/dev`;
      const project = db
        .prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin', ?, ?)`)
        .run(path, `${ORIGIN}/projects/${path}/tr/default/`).lastInsertRowid;
      const tag = db.prepare(`INSERT INTO tags (name) VALUES (?)`).run(`style${i}`).lastInsertRowid;
      db.prepare(`INSERT INTO style_rules (tag_id, body) VALUES (?, ?)`).run(tag, `Guide ${i}`);
      db.prepare(`INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)`).run(project, tag);
      return styleGuideFor(db, Number(project));
    });

  const remembered = (source: string, answer: string, styleGuide: string): void => {
    rememberTranslations(db, [{ i: 0, s: source }], [{ i: 0, t: answer }], {
      context: { styleGuide, terms: [] },
      provider: 'claude',
      model: 'm',
    });
  };

  /** Answers by source and by the number of the project's guide. */
  const answering = (answer: (source: string, guide: number) => string): TranslationProvider => ({
    name: 'claude',
    translate: (request) => {
      const guide = Number(/Guide (\d)/.exec(request.context.styleGuide)?.[1] ?? -1);
      return Promise.resolve(request.items.map((item) => ({ i: item.i, t: answer(item.s, guide) })));
    },
  });

  const decide = async (provider: TranslationProvider, lookAhead = true) => {
    start(provider, { mode: 'dry_run', model: 'm', lookAhead });
    await finish();
    return audit().map((r) => [r.translationId, r.action, r.basis, r.proposal]);
  };

  it('keeps approving a row an older answer agrees with, though this run asked the question anew', async () => {
    remembered('Save', 'Sakla', 'other A');
    remembered('Save', 'Kayıt', 'other B');
    const rows = [row(1, 'Save', 'Sakla'), row(2, 'Save', 'Başka')];
    // The walk's read arrives after the look-ahead has its answer.
    stubSite({
      queues: { p0: rows },
      page: (_slug, n) => (n > 1 ? turns(50).then(() => new Response(queuePage(rows))) : undefined),
    });

    expect(await decide(answering(() => 'Kaydet'))).toEqual([
      [1, 'candidate_approve', 'memory', null],
      [2, 'candidate_reject', 'model', 'Kaydet'],
    ]);
  });

  it('repeats an echoed quote as memory keeps it', async () => {
    const rows = [row(1, 'A "b"', 'Başka'), row(2, 'A "b"', 'Yine başka')];
    stubSite({
      queues: { p0: rows },
      page: (_slug, n) => (n > 1 ? turns(50).then(() => new Response(queuePage(rows))) : undefined),
    });
    // The quotes arrive still escaped, as an echoed payload does.
    const provider = answering((source) => `TR ${source}`.replaceAll('"', '\\"'));

    const decided = await decide(provider);
    expect(decided[1]).toEqual([2, 'candidate_reject', 'memory', 'TR A "b"']);
  });

  it('asks again after a refused answer, so one bad reply does not decide every target', async () => {
    projects(2);
    stubSite({ queues: { p0: [row(1, 'Save', 'Kaydet')], p1: [row(2, 'Save', 'Kaydet')] } });

    expect(await decide(answering((_source, guide) => (guide === 0 ? '' : 'Kaydet')))).toEqual([
      [1, 'skipped', 'model', null],
      [2, 'candidate_approve', 'model', null],
    ]);
  });

  it('prefers an answer held under the project\'s own rules to one asked for another target', async () => {
    const [, second] = projects(2);
    remembered('Save', 'Sakla', second!);
    remembered('Save', 'Kayıt', 'other');
    // The first target's row is gone when the walk reads it: only the look-ahead asked.
    stubSite({
      queues: { p0: [row(1, 'Save', 'Başka')], p1: [row(2, 'Save', 'Başka')] },
      page: (slug, n) => (slug === 'p0' && n > 1 ? turns(50).then(() => new Response(queuePage([]))) : undefined),
    });

    expect(await decide(answering(() => 'Kaydet'))).toEqual([[2, 'candidate_reject', 'memory', 'Sakla']]);
  });

  /**
   * `Save...` and `Save` are two questions that AI memory answers for each other
   * (the variant key), so which is asked, and whether both are, follows from the
   * order of asking. Both outcomes are pinned.
   */
  it.each([
    [false, [2, 'candidate_reject', 'memory', 'Kaydet']],
    [true, [2, 'candidate_reject', 'model', 'Sakla']],
  ])('asks both forms of a string two targets have at once (look-ahead %s)', async (lookAhead, second) => {
    stubSite({ queues: { p0: [row(1, 'Save...', 'Başka')], p1: [row(2, 'Save', 'Başka')] } });
    const other = gate();
    const inner = answering((source) => (source === 'Save' ? 'Sakla' : 'Kaydet...'));
    const provider: TranslationProvider = {
      name: 'claude',
      async translate(request) {
        if (request.items[0]!.s === 'Save') other.release();
        // Looking ahead, the first request is still out when the second target asks.
        else if (lookAhead) await other.wait;
        return inner.translate(request);
      },
    };

    expect(await decide(provider, lookAhead)).toEqual([[1, 'candidate_reject', 'model', 'Kaydet...'], second]);
  });

  it.each([
    [false, [51, 'candidate_reject', 'memory', 'Kaydet']],
    [true, [51, 'candidate_reject', 'model', 'Sakla']],
  ])('asks both forms of a string one target gathers in two turns (look-ahead %s)', async (lookAhead, last) => {
    const first = [...Array.from({ length: 49 }, (_, i) => row(i + 1, `F${i}`)), row(50, 'Save...', 'Başka')];
    const pager = `<div class="paging"><a class="next" href="${ORIGIN}/projects/wp-plugins/p0/dev/tr/default/?page=2">Next</a></div>`;
    let fetched = 0;
    stubSite({
      queues: { p0: first },
      page: () => {
        // Pages alternate: the look-ahead reads both, then the walk does.
        fetched += 1;
        return Promise.resolve(
          new Response(fetched % 2 === 1 ? queuePage(first) + pager : queuePage([row(51, 'Save', 'Başka')])),
        );
      },
    });
    const provider = answering((source) => (source === 'Save' ? 'Sakla' : source === 'Save...' ? 'Kaydet...' : `TR ${source}`));

    expect((await decide(provider, lookAhead))[50]).toEqual(last);
  });

  /**
   * The same order of asking, by rows that move between the two reads: a prepared answer is
   * in AI memory at once, so a row the earlier target only gets later is answered
   * from what the later target was told, under the later project's guide.
   */
  it('answers a row that appears late from what a later target was already told', async () => {
    projects(2);
    const later = gate();
    stubSite({
      queues: { p0: [row(1, 'Here', 'TR Here')], p1: [row(3, 'Late', 'B')] },
      page: (slug, n) => {
        if (slug !== 'p0' || n === 1) return undefined;
        return later.wait.then(() => new Response(queuePage([row(1, 'Here', 'TR Here'), row(2, 'Late', 'A')])));
      },
    });
    const provider = answering((source, guide) => (source === 'Late' ? ['A', 'B'][guide]! : `TR ${source}`));
    start(provider, { mode: 'dry_run', model: 'm' });
    await vi.waitFor(() => expect(queueWorkerManager.getState().prepared).toBe(1));
    later.release();
    await finish();

    // Without the look-ahead: row 2 is approved 'model' (A) and row 3 rejected with proposal A.
    expect(audit().map((r) => [r.translationId, r.action, r.basis, r.proposal])).toEqual([
      [1, 'candidate_approve', 'model', null],
      [2, 'candidate_reject', 'memory', 'B'],
      [3, 'candidate_approve', 'model', null],
    ]);
  });
});

describe('a 429 that halts the run while a write is out', () => {
  it.each([
    ['approve', { autoReject: true }, 'TR Save', 'approve_error'],
    ['save', { autoReject: false, autoUpdate: true }, 'Başka', 'update_error'],
  ] as const)('audits the %s POST answered 429 as not applied, with one error', async (_name, options, translation, action) => {
    const written = gate();
    const limited = gate();
    const answer = gate();
    let posted = false;
    stubSite({
      queues: { p0: [row(1, 'Save', translation)], p1: [row(2, 'Other')] },
      // The look-ahead meets the limit only once the walk's write is out.
      page: (slug) =>
        slug === 'p1' ? limited.wait.then(() => new Response('slow down', { status: 429 })) : undefined,
    });
    const site = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      if (init?.method !== 'POST') return site(input, init);
      posted = true;
      written.release();
      return answer.wait.then(() => new Response('slow down', { status: 429 }));
    });
    start(model().provider, options);

    await written.wait;
    limited.release();
    await vi.waitFor(() => expect(queueWorkerManager.getState().phase).toBe('error'));
    answer.release();
    const state = await finish();

    expect(posted).toBe(true);
    expect(audit().map((r) => r.action)).toEqual([action]);
    expect(queueLogs('error')).toHaveLength(1);
    expect(state.logs.filter((l) => l.level === 'error')).toHaveLength(1);
    expect(db.prepare(`SELECT count(*) AS n FROM pipeline_unknown`).get()).toEqual({ n: 0 });
  });
});

describe('a model that fails', () => {
  /** Longer than one request may carry, so each is asked on its own. */
  const long = (name: string): string => `${name} ${'x'.repeat(2100)}`;

  it('still acts on the rows already answered, then ends with one error', async () => {
    setLanes(2);
    const answer = gate();
    const stub = model((sources) => {
      if (sources[0]!.startsWith('BOOM')) {
        // Fails while the other request is still out.
        setImmediate(() => setImmediate(answer.release));
        return Promise.reject(new Error('quota bitti'));
      }
      return answer.wait;
    });
    stubSite({ queues: { p0: [row(1, long('OK')), row(2, long('BOOM'))], p1: [row(3, 'Later')] } });
    start(stub.provider);

    const state = await finish();
    expect(state).toMatchObject({ phase: 'error', running: false, approved: 1, rowsProcessed: 1, rowsTotal: 1 });
    expect(state.error).toContain('quota bitti');
    expect(posts).toEqual([1]);
    expect(audited()).toEqual([[1, 'approved', 'model']]);
    expect(proposeLogs().map((e) => (JSON.parse(e.details!) as { unitId: number }).unitId)).toEqual([1]);
    expect(queueLogs('error')).toHaveLength(1);
    expect(state.logs.filter((l) => l.level === 'error')).toHaveLength(1);
    // Nothing is asked after the failure.
    expect(stub.calls.filter((c) => c.sources.includes('Later')).length).toBeLessThanOrEqual(1);
    expect(stub.open()).toBe(0);
  });

  it('goes on through targets that need no new answer and halts at the first that does', async () => {
    const tag = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin, pos, ignored)
       VALUES (?, 'Known', NULL, ?, 'Bilinen', 'owner', 'noun', 0)`,
    ).run(sourceHash('Known', undefined), tag);
    const stub = model((sources) => (sources.includes('BOOM') ? Promise.reject(new Error('quota bitti')) : undefined));
    stubSite({ queues: { p0: [row(1, 'Known', 'Bilinen')], p1: [row(2, 'BOOM')], p2: [row(3, 'Unasked')] } });
    start(stub.provider);

    const state = await finish();
    expect(state).toMatchObject({ phase: 'error', approved: 1, targetsCompleted: 1 });
    expect(audited()).toEqual([[1, 'approved', 'glossary']]);
    expect(queueLogs('error').map((e) => e.message)).toEqual([expect.stringContaining('quota bitti')]);
    expect(queueLogs('warn').filter((e) => e.message.startsWith('Model ulaşılamıyor')).length).toBeLessThanOrEqual(1);
  });
});

describe('ending a run in the middle of the look-ahead', () => {
  it('stop aborts every request and leaves nothing running', async () => {
    const stub = model(() => never);
    stubSite({ queues: targets(5) });
    start(stub.provider);
    await vi.waitFor(() => expect(stub.open()).toBe(4));

    queueWorkerManager.stop();
    const state = await finish();

    expect(state).toMatchObject({ phase: 'stopped', running: false, workers: { busy: 0, total: 5 }, prepared: 0 });
    expect(stub.open()).toBe(0);
    expect(stub.calls.every((c) => c.signal?.aborted)).toBe(true);
    expect(posts).toEqual([]);
    expect(queueLogs('error')).toEqual([]);
    const settled = [stub.calls.length, pageReads.length];
    await turns();
    expect([stub.calls.length, pageReads.length]).toEqual(settled);
  });

  /** A model that answers only when released, abort or not. */
  const deaf = () => {
    const held = gate();
    let out = 0;
    const provider: TranslationProvider = {
      name: 'claude',
      async translate(request) {
        out += 1;
        await held.wait;
        out -= 1;
        return request.items.map((item) => ({ i: item.i, t: `TR ${item.s}` }));
      },
    };
    return { provider, release: held.release, out: () => out };
  };

  it('a second 429 on a page read ahead halts the run, which reports running until unwound', async () => {
    const stub = deaf();
    const limited = gate();
    stubSite({
      queues: targets(3),
      page: (slug) =>
        slug === 'p1' ? limited.wait.then(() => new Response('slow down', { status: 429 })) : undefined,
    });
    start(stub.provider);
    await vi.waitFor(() => expect(stub.out()).toBeGreaterThan(0));
    limited.release();

    await vi.waitFor(() => expect(queueWorkerManager.getState().phase).toBe('error'));
    await turns();
    expect(queueWorkerManager.getState().running).toBe(true);
    expect(queueWorkerManager.isActive()).toBe(true);

    stub.release();
    const state = await finish();
    expect(state).toMatchObject({ phase: 'error', running: false });
    expect(state.error).toContain('istek sınırı');
    expect(queueLogs('error')).toHaveLength(1);
    expect(stub.out()).toBe(0);
    expect(posts).toEqual([]);
    expect(reads('p2')).toBe(0);
  });

  it('stop is not idle while a request is still out', async () => {
    const stub = deaf();
    stubSite({ queues: targets(2) });
    start(stub.provider);
    await vi.waitFor(() => expect(stub.out()).toBeGreaterThan(0));

    queueWorkerManager.stop();
    let idle = false;
    void queueWorkerManager.whenIdle().then(() => (idle = true));
    await turns();
    expect([idle, queueWorkerManager.isActive()]).toEqual([false, true]);

    stub.release();
    await finish();
    expect([idle, queueWorkerManager.isActive()]).toEqual([true, false]);
    expect(posts).toEqual([]);
  });
});

describe('a resumed run', () => {
  it('does not prepare rows the run already decided', async () => {
    const stub = model();
    stubSite({
      // Row 1's answer is refused by the checks, so no memory could answer it.
      queues: { p0: [row(1, 'BAD %s'), row(2, 'Save')] },
      post: (id) => (id === 2 ? new Response('no', { status: 403 }) : undefined),
    });
    start(stub.provider, { autoReject: false });
    await finish();
    expect(audited().map(([id, action]) => [id, action])).toEqual([
      [1, 'skipped'],
      [2, 'approve_error'],
    ]);

    stub.calls.length = 0;
    queueWorkerManager.resume(db, {}, stub.provider);
    await finish();
    expect(stub.asked()).toEqual([]);
  });
});

describe('the queue screen', () => {
  it('shows the busy workers and the targets prepared ahead', () => {
    const view = readFileSync(new URL('../panel/src/QueueReview.vue', import.meta.url), 'utf-8');
    expect(view).toContain('data-testid="workers">Worker: {{ state.workers.busy }} / {{ state.workers.total }}<');
    expect(view).toContain('data-testid="prepared">Önceden hazırlanan hedef: {{ state.prepared }}<');
  });
});

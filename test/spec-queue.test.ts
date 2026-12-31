import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { actionsPageSql, actionsWhere, listQueueActions } from '../src/wporg/queueActions.ts';
import type { Judgement, OpenSubmission } from '../src/judge/verdict.ts';
import type { AskOptions } from '../src/judge/ask.ts';
import type { ProposeRequest, ProposeResult } from '../src/server/propose.ts';

/** The model: a stub provider. Rows whose source contains BAD are rejected, UNSURE ones skipped. */
const model = vi.hoisted(() => ({
  calls: [] as { sources: string[]; engine: string | undefined; model: string | undefined }[],
}));

const proposal = vi.hoisted(() => ({
  calls: [] as { sources: string[]; engine: string | undefined; model: string | undefined }[],
  impl: (request: ProposeRequest, engine?: string, modelName?: string): ProposeResult => ({
    proposals: request.items.map((item) => ({
      id: item.id,
      translation: item.source === 'Save' ? 'Kaydet' : item.source === 'Open' ? 'Aç' : `TR ${item.source}`,
      from: 'model' as const,
    })),
    asked: request.items.length,
    reused: 0,
  }),
}));

vi.mock('../src/judge/ask.ts', async (original) => ({
  ...(await original<typeof import('../src/judge/ask.ts')>()),
  askModel: (_db: unknown, submissions: readonly OpenSubmission[], _context: unknown, options: AskOptions) => {
    model.calls.push({ sources: submissions.map((s) => s.source), engine: options.engine, model: options.model });
    const judgements: Judgement[] = submissions.map((s) => ({
      id: s.id,
      verdict: s.source.includes('UNSURE') ? 'unknown' : s.source.includes('BAD') ? 'flagged' : 'agreed',
      basis: 'model',
      reason: `neden ${s.id}`,
    }));
    return Promise.resolve({ judgements, asked: submissions.length });
  },
}));

vi.mock('../src/server/propose.ts', async (original) => ({
  ...(await original<typeof import('../src/server/propose.ts')>()),
  proposeTranslations: (_db: unknown, request: ProposeRequest, options: { engine?: string; model?: string } = {}) => {
    proposal.calls.push({ sources: request.items.map((item) => item.source), engine: options.engine, model: options.model });
    return Promise.resolve(proposal.impl(request, options.engine, options.model));
  },
}));

const { startServer } = await import('../src/server/http.ts');
const { ModelError } = await import('../src/server/errors.ts');
const { queueWorkerManager } = await import('../src/wporg/queueWorker.ts');

const ORIGIN = 'https://translate.wordpress.org';

let db: Db;
let server: ReturnType<typeof startServer>;
let base: string;

const posts: URLSearchParams[] = [];
const fetched: { url: string; cookie: string | undefined }[] = [];

const patternsListing = readFileSync(new URL('./fixtures/wporg-patterns-listing.html', import.meta.url), 'utf-8');
// The recorded page has nothing pending; the counts are set here.
const patternsLocale = readFileSync(new URL('./fixtures/wporg-patterns-locale.html', import.meta.url), 'utf-8')
  .replace(/(class="stats fuzzy">\s*<a[^>]*>)0</, '$12<')
  .replace(/(class="stats waiting">\s*<a[^>]*>)0</, '$15<');

const pluginListing = (slugs: string[]): string =>
  `<div>${slugs
    .map(
      (slug) => `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-plugins/${slug}/">Plugin ${slug}</a></div>
      <div class="project-status-waiting"><span class="project-status-value">3</span></div></div>`,
    )
    .join('')}</div>`;

const themeListing = `<div><div class="project"><div class="project-name"><a href="/locale/tr/default/wp-themes/gamma/">Gamma</a></div>
  <div class="project-status-waiting"><span class="project-status-value">4</span></div></div></div>`;

const pluginDetail = (slug: string, waiting: number, fuzzy: number): string =>
  `<table><tr><td class="set-name"><a href="/projects/wp-plugins/${slug}/dev/tr/default/">Dev</a></td>
   <td class="stats fuzzy">${fuzzy}</td><td class="stats waiting">${waiting}</td></tr></table>`;

const themeDetail = `<table><tr><td class="stats fuzzy">1</td><td class="stats waiting">3</td></tr></table>`;

interface RowSpec {
  id: number;
  source: string;
  translation: string;
  status?: string;
}

const queuePage = (rows: RowSpec[]): string =>
  `<table>${rows
    .map(
      (r) => `<tr class="preview status-${r.status ?? 'waiting'}" row="${r.id + 1000}-${r.id}">
        <td class="original"><span class="original-text">${r.source}</span></td>
        <td class="translation"><span class="translation-text">${r.translation}</span></td>
        <td><button class="approve" data-nonce="a${r.id}">+</button><button class="reject" data-nonce="r${r.id}">-</button></td></tr>`,
    )
    .join('')}</table>`;

/** Rows by queue: a substring of the queue URL decides which page is served. */
let pages: Record<string, RowSpec[]> = {};

const stubSite = (): void => {
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(ORIGIN)) {
      // The local API under test is reached through the real fetch.
      return realFetch(input, init);
    }
    const headers = init?.headers as Record<string, string> | undefined;
    fetched.push({ url, cookie: headers?.Cookie });
    if (init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      posts.push(body);
      return Promise.resolve(
        new Response(`<tr class="preview status-${body.get('status')}" row="1-${body.get('translation_id')}"></tr>`, {
          status: 200,
        }),
      );
    }
    const html = (text: string): Promise<Response> => Promise.resolve(new Response(text, { status: 200 }));
    if (url.includes('/locale/tr/default/wp-plugins/?filter=')) return html(pluginListing(['alpha', 'beta']));
    if (url.includes('/locale/tr/default/wp-themes/?filter=')) return html(themeListing);
    if (url.includes('/locale/tr/default/patterns/?filter=')) return html(patternsListing);
    if (url.includes('/locale/tr/default/wp-plugins/alpha/')) return html(pluginDetail('alpha', 3, 1));
    if (url.includes('/locale/tr/default/wp-plugins/beta/')) return html(pluginDetail('beta', 2, 0));
    if (url.includes('/locale/tr/default/wp-themes/gamma/')) return html(themeDetail);
    if (url.includes('/locale/tr/default/patterns/core/')) return html(patternsLocale);
    const page = Object.entries(pages).find(([prefix]) => url.includes(prefix));
    return html(queuePage(page?.[1] ?? []));
  });
};

const realFetch = globalThis.fetch;

const post = (path: string, body: unknown) =>
  realFetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const scan = async (family: string) =>
  (await (await post('/api/queue-worker/scan', { family })).json()) as {
    projects: { family: string; slug: string; name: string; projectPath: string; url: string; waiting: number; fuzzy: number }[];
    totals: { projects: number; waiting: number; fuzzy: number };
  };

const start = async (body: Record<string, unknown>) => {
  const res = await post('/api/queue-worker/start', { pauseMs: 0, engine: 'claude', ...body });
  expect(res.status).toBe(200);
  await queueWorkerManager.whenIdle();
  return queueWorkerManager.getState();
};

const addGlossary = (source: string, translation: string, kind: 'memory' | 'term', ignored = 0): void => {
  const tagId = (db.prepare(`SELECT id FROM tags WHERE name = 'wordpress'`).get() as { id: number }).id;
  db.prepare(
    `INSERT INTO glossary_entries (source_hash, source_text, msgctxt, tag_id, translation, origin, pos, ignored)
     VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`,
  ).run(sourceHash(source, undefined), source, tagId, translation, kind === 'memory' ? 'trusted' : 'owner', kind === 'term' ? 'noun' : null, ignored);
};

beforeAll(async () => {
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server.close();
  db.close();
});

beforeEach(() => {
  setAppSetting(db, 'wporg_cookie', 'real_cookie');
  db.exec(`DELETE FROM queue_actions; DELETE FROM glossary_entries;`);
  // No test here may spawn a real AI CLI, whichever route it starts a run through.
  db.exec(`UPDATE ai_agents SET command = '/nonexistent/' || id`);
  posts.length = 0;
  fetched.length = 0;
  model.calls.length = 0;
  proposal.calls.length = 0;
  pages = {};
  stubSite();
});

afterEach(async () => {
  queueWorkerManager.stop();
  await queueWorkerManager.whenIdle();
  vi.unstubAllGlobals();
});

describe('scanning the preview', () => {
  it('lists plugins, one row per project, with waiting and fuzzy apart and the totals', async () => {
    const out = await scan('plugin');

    expect(out.projects.map((p) => [p.projectPath, p.waiting, p.fuzzy])).toEqual([
      ['wp-plugins/alpha', 3, 1],
      ['wp-plugins/beta', 2, 0],
    ]);
    expect(out.projects[0]).toMatchObject({ family: 'plugin', name: 'Plugin alpha', url: `${ORIGIN}/locale/tr/default/wp-plugins/alpha/` });
    expect(out.totals).toEqual({ projects: 2, waiting: 5, fuzzy: 1 });
  });

  it('lists themes only', async () => {
    const out = await scan('theme');

    expect(out.projects.map((p) => [p.projectPath, p.waiting, p.fuzzy])).toEqual([['wp-themes/gamma', 3, 1]]);
    expect(out.totals).toEqual({ projects: 1, waiting: 3, fuzzy: 1 });
  });

  it('lists patterns from the recorded listing and locale page shapes', async () => {
    const out = await scan('patterns');

    expect(out.projects).toEqual([
      {
        family: 'patterns',
        slug: 'core',
        name: 'Patterns',
        projectPath: 'patterns/core',
        url: `${ORIGIN}/locale/tr/default/patterns/core/`,
        waiting: 5,
        fuzzy: 2,
      },
    ]);
    expect(out.totals).toEqual({ projects: 1, waiting: 5, fuzzy: 2 });
    // Patterns have no dev/stable sub-projects: one queue per status, on the set itself.
    const res = await (await post('/api/queue-worker/scan', { family: 'patterns' })).json() as { targets: { queueUrl: string; projectPath: string }[] };
    expect(res.targets.map((t) => t.queueUrl)).toEqual([
      `${ORIGIN}/projects/patterns/core/tr/default/?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=waiting`,
      `${ORIGIN}/projects/patterns/core/tr/default/?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=fuzzy`,
    ]);
  });

  it('lists everything for "all" and sums the totals across families', async () => {
    const out = await scan('all');

    expect(out.projects.map((p) => p.projectPath)).toEqual([
      'wp-plugins/alpha',
      'wp-plugins/beta',
      'wp-themes/gamma',
      'patterns/core',
    ]);
    expect(out.totals).toEqual({ projects: 4, waiting: 5 + 3 + 5, fuzzy: 1 + 1 + 2 });
  });

  it('refuses an unknown scope and sends the cookie nowhere but translate.wordpress.org', async () => {
    expect((await post('/api/queue-worker/scan', { family: 'core' })).status).toBe(400);
    await scan('all');
    expect(fetched.length).toBeGreaterThan(0);
    for (const request of fetched) expect(new URL(request.url).origin).toBe(ORIGIN);
  });
});

describe('starting with selected projects', () => {
  const twoPlugins = (): void => {
    pages = {
      'wp-plugins/alpha/dev/tr/default/': [{ id: 1, source: 'Save', translation: 'Kaydet' }],
      'wp-plugins/beta/dev/tr/default/': [{ id: 2, source: 'Open', translation: 'Aç' }],
    };
  };

  it('walks every project in scope when no targets are given', async () => {
    twoPlugins();
    await start({ family: 'plugin' });

    expect(listQueueActions(db).rows.map((r) => r.slug).sort()).toEqual(['alpha', 'alpha', 'beta']);
  });

  it('walks only the selected projects and never opens the others', async () => {
    twoPlugins();
    await start({ family: 'plugin', targets: ['wp-plugins/beta'] });

    expect(new Set(listQueueActions(db).rows.map((r) => r.slug))).toEqual(new Set(['beta']));
    expect(fetched.some((r) => r.url.includes('wp-plugins/alpha'))).toBe(false);
    expect(fetched.some((r) => r.url.includes('wp-plugins/beta'))).toBe(true);
  });

  it('walks a selected patterns project', async () => {
    pages = { 'projects/patterns/core/tr/default/': [{ id: 9, source: 'Hero', translation: 'Kahraman' }] };
    await start({ family: 'all', targets: ['patterns/core'] });

    const rows = listQueueActions(db).rows;
    expect(rows.length).toBeGreaterThan(0);
    expect(new Set(rows.map((r) => r.projectPath))).toEqual(new Set(['patterns/core']));
  });

  it.each([
    ['a string', 'wp-plugins/beta'],
    ['an empty list', []],
    ['a number', [5]],
    ['a path outside the known shapes', ['core/akismet']],
    ['a traversal', ['wp-plugins/../x']],
    ['a sub-project path', ['wp-plugins/alpha/dev']],
    ['an absolute URL', ['https://evil.example/wp-plugins/alpha']],
    ['a mixed list', ['wp-plugins/beta', 7]],
  ])('answers 400 for targets that are %s and starts nothing', async (_name, targets) => {
    const res = await post('/api/queue-worker/start', { pauseMs: 0, engine: 'claude', targets });

    expect(res.status).toBe(400);
    expect(queueWorkerManager.getState().running).toBe(false);
    expect(fetched).toHaveLength(0);
  });
});

describe('what a run does with its verdicts', () => {
  const rows = (): void => {
    pages = {
      'wp-themes/gamma/tr/default/': [
        { id: 1, source: 'Save', translation: 'Kaydet' },
        { id: 2, source: 'BAD word', translation: 'Kötü' },
        { id: 3, source: 'UNSURE thing', translation: 'Belki' },
      ],
    };
  };
  const posted = (): [string, string][] => posts.map((p) => [p.get('translation_id')!, p.get('status')!]);

  it('dry run writes nothing to wordpress.org and compares non-matches with an AI proposal', async () => {
    rows();
    await start({ family: 'theme', mode: 'dry_run' });

    expect(posts).toHaveLength(0);
    const recorded = listQueueActions(db).rows.map((r) => [r.translationId, r.action, r.mode]).sort();
    expect(recorded).toEqual(
      expect.arrayContaining([
        [1, 'candidate_approve', 'dry_run'],
        [2, 'candidate_reject', 'dry_run'],
        [3, 'candidate_reject', 'dry_run'],
      ]),
    );
  });

  it('apply approves an AI-matching submission and rejects AI mismatches', async () => {
    rows();
    await start({ family: 'theme', mode: 'apply', autoApprove: true, autoReject: true });

    const done = new Map(posted().map(([id, status]) => [id, status]));
    // Each queue (waiting, fuzzy) serves the same rows; the rule is what matters.
    expect(done.get('1')).toBe('current');
    expect(done.get('2')).toBe('rejected');
    expect(done.get('3')).toBe('rejected');
  });

  it('apply with auto-reject off leaves the flagged rows untouched but still approves', async () => {
    rows();
    await start({ family: 'theme', mode: 'apply', autoApprove: true, autoReject: false });

    const done = new Map(posted().map(([id, status]) => [id, status]));
    expect(done.get('1')).toBe('current');
    expect(done.has('2')).toBe(false);
    expect(done.has('3')).toBe(false);
    expect(listQueueActions(db, { action: 'left_rejectable' }).total).toBeGreaterThan(0);
    expect(listQueueActions(db, { action: 'candidate_reject' }).total).toBe(0);
  });

  it('apply with both automatic flags off leaves every row in the queue: skipped, never counted as approved or rejected', async () => {
    rows();
    const state = await start({ family: 'theme', mode: 'apply', autoApprove: false, autoReject: false });

    expect(posts).toHaveLength(0);
    expect(state.approved).toBe(0);
    expect(state.rejected).toBe(0);
    expect(state.skipped).toBe(state.rowsProcessed);
    const byId = new Map(listQueueActions(db).rows.map((r) => [r.translationId, r.action]));
    expect(byId.get(1)).toBe('left_approvable');
    expect(byId.get(2)).toBe('left_rejectable');
    expect(byId.get(3)).toBe('left_rejectable');
    const texts = state.logs.map((l) => l.text);
    expect(texts.some((t) => t.includes('#1') && t.includes('BIRAKILDI') && t.includes('uygun bulundu, otomatik onay kapalı'))).toBe(true);
    expect(texts.some((t) => t.includes('#2') && t.includes('BIRAKILDI') && t.includes('Gerekçe: AI önerisi') && t.includes('otomatik ret kapalı'))).toBe(true);
    expect(texts.some((t) => t.includes('ONAY ADAYI') || t.includes('RET ADAYI'))).toBe(false);
  });

  it('writes local rejection reasons into system_logs and queue_actions', async () => {
    db.exec(`DELETE FROM system_logs`);
    pages = {
      'wp-themes/gamma/tr/default/': [
        { id: 2, source: 'BAD word', translation: 'Kötü' },
        { id: 5, source: 'Use %1$s and %2$s', translation: 'Yalnızca %s kullan' },
      ],
    };
    await start({ family: 'theme', mode: 'apply', autoApprove: true, autoReject: true });

    const logs = (id: number, action: string) =>
      (db.prepare(`SELECT level, category, message, details FROM system_logs WHERE category = 'queue_worker'`).all() as { level: string; category: string; message: string; details: string | null }[])
        .map((r) => ({ ...r, d: r.details ? (JSON.parse(r.details) as Record<string, unknown>) : {} }))
        .filter((r) => r.d.translationId === id && r.d.action === action);

    const model = logs(2, 'rejected')[0]!;
    expect(model.message).toContain('Gerekçe: AI önerisi');
    expect(model.d).toMatchObject({ basis: 'model' });
    expect(listQueueActions(db, { action: 'rejected' }).rows.find((r) => r.translationId === 2)?.reason).toContain('AI önerisi');

    const check = logs(5, 'rejected')[0]!;
    expect(check.d.basis).toBe('check');
    expect(typeof check.d.reason).toBe('string');
    expect(check.d.reason).toMatch(/Placeholders differ/);
    expect(check.message).toContain(`Gerekçe: ${String(check.d.reason)}`);
    expect(listQueueActions(db, { action: 'rejected' }).rows.find((r) => r.translationId === 5)?.reason).toBe(check.d.reason);

    db.exec(`DELETE FROM system_logs`);
    await start({ family: 'theme', mode: 'apply', autoApprove: true, autoReject: false });
    const left = logs(2, 'left_rejectable')[0]!;
    expect(left.message).toContain('Gerekçe: AI önerisi');
    expect(left.d.reason).toContain('AI önerisi');
    expect(listQueueActions(db, { action: 'left_rejectable' }).rows.find((r) => r.translationId === 2)?.reason).toContain('AI önerisi');
  });

  it('approves a Terim Bankası-exact row without asking the model', async () => {
    addGlossary('Save', 'Kaydet', 'memory');
    pages = { 'wp-themes/gamma/tr/default/': [{ id: 1, source: 'Save', translation: 'Kaydet' }] };
    await start({ family: 'theme', mode: 'apply' });

    expect(model.calls).toHaveLength(0);
    expect(posted()[0]).toEqual(['1', 'current']);
    expect(listQueueActions(db, { action: 'approved' }).rows[0]).toMatchObject({ basis: 'glossary', verdict: 'exact', engine: null, model: null });
  });

  it('approves a Sözlük-exact row (any tag) without asking the model', async () => {
    addGlossary('Save', 'Kaydet', 'term');
    pages = { 'wp-themes/gamma/tr/default/': [{ id: 1, source: 'Save', translation: 'Kaydet' }] };
    await start({ family: 'theme', mode: 'apply' });

    expect(model.calls).toHaveLength(0);
    expect(posted()[0]).toEqual(['1', 'current']);
    expect(listQueueActions(db, { action: 'approved' }).rows[0]).toMatchObject({ basis: 'glossary' });
  });

  it('approves a variant row (Search... against the entry Search) without asking the model', async () => {
    addGlossary('Search', 'ara', 'memory');
    pages = { 'wp-themes/gamma/tr/default/': [{ id: 1, source: 'Search...', translation: 'ara...' }] };
    await start({ family: 'theme', mode: 'apply' });

    expect(model.calls).toHaveLength(0);
    expect(posted()[0]).toEqual(['1', 'current']);
    expect(listQueueActions(db, { action: 'approved' }).rows[0]).toMatchObject({ basis: 'glossary', verdict: 'exact' });
  });

  it.each(['memory', 'term'] as const)('does not treat an ignored %s row as a local match: AI is consulted', async (kind) => {
    addGlossary('Save', 'Kaydet', kind, 1);
    pages = { 'wp-themes/gamma/tr/default/': [{ id: 1, source: 'Save', translation: 'Kaydet' }] };
    await start({ family: 'theme', mode: 'dry_run' });

    // Waiting and fuzzy queues, each asked ahead of the walk and by it (the stub keeps no answers).
    expect(proposal.calls).toHaveLength(4);
    expect(listQueueActions(db).rows[0]).toMatchObject({ basis: 'model', action: 'candidate_approve' });
  });

  it('passes the chosen engine and model to the provider and records them for model answers only', async () => {
    addGlossary('Save', 'Kaydet', 'memory');
    pages = {
      'wp-themes/gamma/tr/default/': [
        { id: 1, source: 'Save', translation: 'Kaydet' },
        { id: 2, source: 'Open', translation: 'Aç' },
      ],
    };
    const state = await start({ family: 'theme', mode: 'dry_run', engine: 'codex', model: 'gpt-x', autoReject: false });

    expect(state).toMatchObject({ engine: 'codex', model: 'gpt-x' });
    expect(proposal.calls.every((c) => c.engine === 'codex' && c.model === 'gpt-x')).toBe(true);
    const byId = new Map(listQueueActions(db).rows.map((r) => [r.translationId, r]));
    expect(byId.get(2)).toMatchObject({ basis: 'model', engine: 'codex', model: 'gpt-x' });
    expect(byId.get(1)).toMatchObject({ basis: 'glossary', engine: null, model: null });
  });

  it('keeps the new options in the live state', async () => {
    rows();
    const state = await start({ family: 'theme', mode: 'dry_run', autoReject: false });

    expect(state.rowsExpected).toBe(4);
    expect(state.logs.every((l) => /^\d{2}\.\d{2}\.\d{4} \d{2}:\d{2}:\d{2}$/.test(l.time))).toBe(true);
    expect(state.logs.some((l) => l.text.includes('#2') && l.text.includes('Gerekçe: AI önerisi'))).toBe(true);
  });
});

describe('the audit listing', () => {
  const record = (id: number, action: string): void => {
    db.prepare(
      `INSERT INTO queue_actions (run_id, mode, project_path, slug, translation_id, source, translation, action)
       VALUES ('r', 'apply', 'wp-themes/g', 'g', ?, 's', 't', ?)`,
    ).run(id, action);
  };

  const list = async (query: string) =>
    (await (await realFetch(`${base}/api/queue-worker/actions?${query}`)).json()) as {
      total: number;
      rows: { translationId: number }[];
    };

  it('filters by action, newest first, with paging', async () => {
    record(1, 'rejected');
    record(2, 'approved');
    record(3, 'rejected');
    record(4, 'rejected');

    expect((await list('action=rejected')).rows.map((r) => r.translationId)).toEqual([4, 3, 1]);
    const page = await list('action=rejected&limit=2&offset=1');
    expect(page.total).toBe(3);
    expect(page.rows.map((r) => r.translationId)).toEqual([3, 1]);
  });

  it('knows no date or run parameters any more: they do not narrow the list', async () => {
    record(1, 'rejected');
    record(2, 'approved');
    for (const query of ['from=2999-01-01', 'to=2000-01-01', 'runId=other', 'from=yesterday']) {
      const res = await realFetch(`${base}/api/queue-worker/actions?${query}`);
      expect(res.status).toBe(200);
      expect(((await res.json()) as { total: number }).total).toBe(2);
    }
  });

  it('pages the action filter by index, never the table', () => {
    const { sql } = actionsWhere({ action: 'rejected' });
    const plan = (db.prepare(`EXPLAIN QUERY PLAN ${actionsPageSql(sql)}`).all('rejected', 10, 0) as { detail: string }[])
      .map((r) => r.detail)
      .join(' | ');

    expect(plan).toContain('idx_queue_actions_action');
    expect(plan).not.toMatch(/SCAN a\b/);
    expect(plan).not.toMatch(/SCAN queue_actions(?! USING)/);
  });
});

describe('the queue screen controls', () => {
  const source = readFileSync(new URL('../panel/src/QueueReview.vue', import.meta.url), 'utf-8');
  const script = source.split('<template>')[0]!;
  const template = source.split('<template>').slice(1).join('<template>');

  it('offers the four scopes, patterns included', () => {
    for (const value of ['all', 'plugin', 'theme', 'patterns']) {
      expect(template).toContain(`v-model="config.family" type="radio" value="${value}"`);
    }
  });

  it('lists one row per project with a checkbox each, a select-all, separate counts and totals', () => {
    expect(template).toContain('v-for="p in previewProjects"');
    expect(template).toContain('data-testid="select-all"');
    expect(template).toContain('@change="toggleAll(');
    expect(template).toContain('p.waiting');
    expect(template).toContain('p.fuzzy');
    expect(template).toContain(':href="p.url"');
    expect(template).toContain('data-testid="preview-totals"');
    expect(script).toContain("'Tümünü değerlendir'");
    expect(script).toContain('Seçilenleri değerlendir (');
  });

  it('offers no simulation: no mode radios, no candidate wording, always apply', () => {
    expect(template).not.toContain('v-model="config.mode"');
    expect(source).not.toMatch(/Simülasyon|Dry-Run|Onay Adayı|Ret Adayı|Canlı Uygula/);
    const start = script.slice(script.indexOf('async function handleStart'), script.indexOf('async function handleStop'));
    expect(start).toContain("mode: 'apply'");
    expect(start).toMatch(/confirm\(/);
  });

  it('evaluates only after a preview; ticked rows send targets, none ticked walks the whole scope', () => {
    expect(script).toContain('!hasPreview.value');
    expect(script).not.toMatch(/hasPreview\.value && selected\.value\.length === 0/);
    expect(script).toContain('...(selected.value.length > 0 ? { targets: [...selected.value] } : {})');
    expect(template).toContain('Uygun bulunanları onayla');
    expect(template).toContain('Uygun bulunmayanları reddet (kapalıysa kuyrukta bırakılır)');
    expect(script).toContain('left_approvable');
    expect(script).toContain('left_rejectable');
  });

  it('starts with the ticked projects as targets and the picked engine', () => {
    const start = script.slice(script.indexOf('async function handleStart'), script.indexOf('async function handleStop'));
    expect(start).toContain('targets: [...selected.value]');
    expect(start).toContain('engine: agent.id');
  });

  it('picks the tool from the enabled ones: a select above one, a read-only line for one, a disabled start for none', () => {
    expect(script).toContain('enabledAgents()');
    expect(template).toContain('v-if="agents.length > 1"');
    expect(template).toContain('data-testid="engine-select"');
    expect(template).toContain('data-testid="engine-model"');
    expect(template).toContain('data-testid="no-engine"');
    expect(script).toContain('noEngine.value ||');
    expect(template).toMatch(/data-testid="start"\s+:disabled="busy \|\| cannotStart"/);
  });

  it('disables every control while a run or a scan is going, except Durdur', () => {
    expect(script).toMatch(/const busy = computed\(\(\) => isRunning\.value \|\| scanningPreview\.value \|\| startingWorker\.value\)/);
    expect(template).toMatch(/data-testid="stop"\s+:disabled="stoppingWorker"/);
    expect(template).toContain('v-if="busy"');
    expect(template).not.toContain(':disabled="isRunning"');
    for (const control of ['data-testid="scan"', 'data-testid="auto-reject"', 'data-testid="action-filter"']) {
      const at = template.indexOf(control);
      expect(at).toBeGreaterThan(-1);
      expect(template.slice(at, template.indexOf('>', at))).toContain('busy');
    }
    expect(script).toContain('stopQueueScan()');
  });

  it('shows the latest run only: an action filter, no scope or date controls, time, engine/model and basis per row', () => {
    expect(script).toContain('action: actionFilter.value');
    for (const gone of ['audit-scope', 'date-from', 'date-to', 'dateFrom', 'dateTo', 'auditScope', 'Tüm kayıtlar']) {
      expect(source).not.toContain(gone);
    }
    expect(template).toContain('data-testid="action-time"');
    expect(template).toContain('data-testid="action-engine"');
    expect(template).toContain('data-testid="basis-badge"');
    expect(template).toContain('data-testid="audit-next"');
  });
});

describe('resuming over HTTP', () => {
  const resume = async (body: unknown) => {
    const res = await post('/api/queue-worker/resume', body);
    return { status: res.status, body: (await res.json()) as { error?: string; runId?: string } };
  };

  it('takes up a run the model halted, and refuses bad or pointless requests', async () => {
    db.exec(`DELETE FROM pipeline_runs`);
    expect(await resume({})).toMatchObject({ status: 400, body: { error: 'Sürdürülecek bir kuyruk çalışması yok.' } });

    pages = { 'wp-themes/gamma/tr/default/': [{ id: 1, source: 'UNSURE thing', translation: 'Belki' }] };
    const working = proposal.impl;
    proposal.impl = () => {
      throw new ModelError('yok', 'claude', null, 'kota');
    };
    let halted;
    try {
      halted = await start({ family: 'theme', mode: 'dry_run' });
    } finally {
      proposal.impl = working;
    }
    expect(halted.phase).toBe('error');

    expect((await resume({ autoReject: false })).status).toBe(400);
    db.prepare(`UPDATE ai_agents SET enabled = 0 WHERE id = 'codex'`).run();
    const disabled = await resume({ engine: 'codex' });
    db.prepare(`UPDATE ai_agents SET enabled = 1 WHERE id = 'codex'`).run();
    expect(disabled.status).toBe(400);
    expect(disabled.body.error).toContain('etkin bir yapay zekâ aracı değil');

    const resumed = await resume({ engine: 'codex' });
    expect(resumed).toMatchObject({ status: 200, body: { runId: halted.runId } });
    await queueWorkerManager.whenIdle();
    expect(queueWorkerManager.getState()).toMatchObject({ phase: 'done', engine: 'codex' });
  });
});

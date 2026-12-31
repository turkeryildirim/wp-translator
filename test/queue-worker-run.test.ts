import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { listQueueActions } from '../src/wporg/queueActions.ts';
import type { JudgeRequest, JudgeResult } from '../src/server/judge.ts';
import type { ProposeRequest, ProposeResult } from '../src/server/propose.ts';
import { ModelError } from '../src/server/errors.ts';

const judge = vi.hoisted(() => ({
  impl: (_request: JudgeRequest): Promise<JudgeResult> =>
    Promise.reject(new Error('judge stub not set')),
  calls: 0,
}));

const proposal = vi.hoisted(() => ({
  impl: (_request: ProposeRequest): Promise<ProposeResult> =>
    Promise.reject(new Error('proposal stub not set')),
}));

vi.mock('../src/server/judge.ts', async (original) => ({
  ...(await original<typeof import('../src/server/judge.ts')>()),
  judgeSubmissions: (_db: unknown, request: JudgeRequest) => {
    judge.calls += 1;
    return judge.impl(request);
  },
}));

vi.mock('../src/server/propose.ts', async (original) => ({
  ...(await original<typeof import('../src/server/propose.ts')>()),
  proposeTranslations: (_db: unknown, request: ProposeRequest) => proposal.impl(request),
}));

const { queueWorkerManager } = await import('../src/wporg/queueWorker.ts');
const { readPipeline, resetInterruptedRun } = await import('../src/db/pipeline.ts');

const ORIGIN = 'https://translate.wordpress.org';
const QUEUE = `${ORIGIN}/projects/wp-plugins/sample/dev/tr/default/`;

const listing = (slugs: string[]): string =>
  `<div>${slugs
    .map(
      (slug) => `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-plugins/${slug}/">${slug}</a></div>
      <div class="project-status-waiting"><span class="project-status-value">2</span></div></div>`,
    )
    .join('')}</div>`;

const detail = (slug: string): string =>
  `<table><tr><td class="set-name"><a href="/projects/wp-plugins/${slug}/dev/tr/default/">Dev</a></td>
   <td class="stats fuzzy">0</td><td class="stats waiting">2</td></tr></table>`;

interface RowSpec {
  id: number;
  originalId?: number;
  source: string;
  translation: string;
  approve?: boolean;
  reject?: boolean;
  status?: string;
  /** Render the editor row with its save button (default: no editor row). */
  save?: boolean;
}

const queuePage = (rows: RowSpec[]): string =>
  `<table>${rows
    .map(
      (r) => `<tr class="preview status-${r.status ?? 'waiting'}" row="${r.originalId ?? r.id + 1000}-${r.id}">
        <td class="original"><span class="original-text">${r.source}</span></td>
        <td class="translation"><span class="translation-text">${r.translation}</span></td>
        <td>${r.approve === false ? '' : `<button class="approve" data-nonce="a${r.id}">+</button>`}
            ${r.reject === false ? '' : `<button class="reject" data-nonce="r${r.id}">-</button>`}</td></tr>${
              r.save
                ? `<tr class="editor" row="${r.originalId ?? r.id + 1000}-${r.id}"><td><button class="translation-actions__save" data-nonce="s${r.id}">Save</button></td></tr>`
                : ''
            }`,
    )
    .join('')}</table>`;

interface Site {
  history?: (signal: AbortSignal | null | undefined) => RowSpec[];
  slugs?: string[];
  /** A project's own page (default: two waiting on dev). */
  detail?: (slug: string) => string;
  pages?: Record<string, RowSpec[]>;
  post?: (body: URLSearchParams) => Response | Promise<Response>;
  projectStatus?: Record<string, number>;
}

const posts: string[] = [];
const fetched: string[] = [];

const stubSite = (site: Site): void => {
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    fetched.push(url);
    if (init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      posts.push(body.toString());
      return Promise.resolve(
        site.post
          ? site.post(body)
          : new Response(
              `<tr class="preview status-${body.get('status')}" row="1-${body.get('translation_id')}"></tr>`,
              { status: 200 },
            ),
      );
    }
    if (url.includes('?filter=strings-waiting-and-fuzzy')) {
      return Promise.resolve(new Response(listing(site.slugs ?? ['sample']), { status: 200 }));
    }
    if (url.includes('/locale/tr/default/wp-plugins/')) {
      const status = site.projectStatus?.[url.split('/').filter(Boolean).at(-1) ?? ''];
      return Promise.resolve(
        status ? new Response('x', { status }) : new Response((site.detail ?? detail)(/wp-plugins\/([^/]+)\//.exec(url)![1]!), { status: 200 }),
      );
    }
    if (site.history && new URL(url).searchParams.has('filters[original_id]')) {
      return Promise.resolve(new Response(queuePage(site.history(init?.signal))));
    }
    const page = Object.entries(site.pages ?? {}).find(([prefix]) => url.includes(prefix));
    return Promise.resolve(new Response(queuePage(page?.[1] ?? []), { status: 200 }));
  });
};

const verdictFor = (request: JudgeRequest, verdict: 'exact' | 'flagged' | 'unknown'): JudgeResult => ({
  asked: 0,
  reused: 0,
  judgements: request.items.map((item) => ({
    id: item.id,
    verdict,
    basis: verdict === 'exact' ? 'glossary' : 'model',
    reason: `neden ${item.id}`,
    ...(verdict === 'flagged' ? { expected: 'Doğrusu', proposal: 'Doğrusu' } : {}),
  })),
});

let db: Db;

const settle = async (): Promise<void> => {
  await queueWorkerManager.whenIdle();
};

beforeEach(() => {
  db = openDb(':memory:');
  setAppSetting(db, 'wporg_cookie', 'real_cookie');
  posts.length = 0;
  fetched.length = 0;
  judge.calls = 0;
  judge.impl = (request) => Promise.resolve(verdictFor(request, 'exact'));
  proposal.impl = (request) =>
    Promise.resolve({
      proposals: request.items.map((item) => ({ id: item.id, translation: 'Doğrusu', from: 'model' as const })),
      asked: request.items.length,
      reused: 0,
    });
});

afterEach(async () => {
  queueWorkerManager.stop();
  await settle();
  vi.unstubAllGlobals();
});

const run = async (mode: 'dry_run' | 'apply' = 'dry_run') => {
  const started = queueWorkerManager.start(db, { mode, pauseMs: 0, family: 'plugin' });
  await settle();
  return { started, finished: queueWorkerManager.getState() };
};

describe('the audit trail', () => {
  it('rejects a non-matching submission without letting the judge model approve it', async () => {
    stubSite({
      pages: {
        'sample/dev': [
          { id: 1, source: 'Save', translation: 'Kaydet' },
          { id: 2, source: 'Cancel', translation: 'Yok' },
        ],
      },
    });
    judge.impl = (request) => Promise.resolve({
      asked: 0,
      reused: 0,
      judgements: request.items.map((item) => item.id === 1
        ? { id: item.id, verdict: 'exact' as const, basis: 'glossary' as const, reason: 'Sözlük' }
        : { id: item.id, verdict: 'unknown' as const, basis: 'model' as const, reason: 'model çağrılmadı' }),
    });

    queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin', autoReject: true });
    await settle();
    const state = queueWorkerManager.getState();

    expect(judge.calls).toBe(1);
    expect(posts.map((value) => new URLSearchParams(value).get('status'))).toEqual(['current', 'rejected']);
    expect(state.approved).toBe(1);
    expect(state.rejected).toBe(1);
  });

  it('records one durable row per decided row in a dry run, with basis, engine, model and proposal', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Kaydet' }, { id: 2, source: 'Cancel', translation: 'Yok' }] } });
    judge.impl = (request) =>
      Promise.resolve({
        asked: 1,
        reused: 0,
        judgements: [
          { id: 1, verdict: 'exact', basis: 'glossary', reason: 'Sözlük' },
          { id: 2, verdict: 'flagged', basis: 'model', reason: 'Yanlış', expected: 'İptal', proposal: 'İptal' },
        ].filter((j) => request.items.some((i) => i.id === j.id)) as JudgeResult['judgements'],
      });

    const { started, finished } = await run('dry_run');

    expect(started.runId).toMatch(/^[0-9a-f-]{36}$/);
    expect(finished.runId).toBe(started.runId);
    expect(finished.engine).not.toBe('');
    expect(posts).toHaveLength(0);

    const { total, rows } = listQueueActions(db, { runId: started.runId });
    expect(total).toBe(2);
    const byId = new Map(rows.map((r) => [r.translationId, r]));
    expect(byId.get(1)).toMatchObject({ action: 'candidate_approve', basis: 'glossary', mode: 'dry_run', slug: 'sample' });
    expect(byId.get(2)).toMatchObject({
      action: 'candidate_reject',
      basis: 'model',
      expected: 'İptal',
      proposal: 'İptal',
      engine: finished.engine,
    });
    expect(byId.get(2)!.model).toBeTruthy();
  });

  it('records applied decisions and keeps them past the system_logs retention', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 7, source: 'Save', translation: 'Kaydet' }] } });
    const { started } = await run('apply');

    expect(posts).toHaveLength(1);
    expect(listQueueActions(db, { runId: started.runId, action: 'approved' }).total).toBe(1);

    // The 90-day purge only reaches system_logs.
    db.prepare(`UPDATE system_logs SET created_at = datetime('now', '-100 days')`).run();
    db.prepare(`UPDATE queue_actions SET created_at = datetime('now', '-100 days')`).run();
    const { logMessage } = await import('../src/db/logs.ts');
    logMessage(db, { level: 'info', category: 'x', message: 'trigger purge' });
    expect(listSystemLogs(db, { category: 'queue_worker' }).total).toBe(0);
    expect(listQueueActions(db).total).toBe(1);
  });

  it('serialises a failed POST as its message, not as {}', async () => {
    stubSite({
      pages: { 'sample/dev': [{ id: 7, source: 'Save', translation: 'Kaydet' }] },
      post: () => new Response('<html>nope</html>', { status: 200 }),
    });
    const { started } = await run('apply');

    const row = listQueueActions(db, { runId: started.runId }).rows[0]!;
    // A 200 without the confirming row does not say whether it was applied.
    expect(row.action).toBe('approve_indeterminate');
    expect(row.httpError).toMatch(/doğrulanamadı/);
    const log = listSystemLogs(db, { category: 'queue_worker', level: 'error' }).entries[0]!;
    expect(log.details).not.toMatch(/"err":\s*\{\}/);
    expect(log.details).toMatch(/doğrulanamadı/);
  });

  it('logs an aborted in-flight POST as indeterminate, never as a failure to approve', async () => {
    let release: () => void = () => {};
    stubSite({
      pages: { 'sample/dev': [{ id: 7, source: 'Save', translation: 'Kaydet' }] },
      post: () =>
        new Promise<Response>((_resolve, reject) => {
          release = () => reject(new DOMException('aborted', 'AbortError'));
        }),
    });
    queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin' });
    for (let i = 0; i < 200 && posts.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(posts).toHaveLength(1);

    queueWorkerManager.stop();
    release();
    await settle();

    const rows = listQueueActions(db).rows;
    expect(rows.map((r) => r.action)).toEqual(['approve_indeterminate']);
    const texts = queueWorkerManager.getState().logs.map((l) => l.text).join('\n');
    expect(texts).not.toContain('Onaylanamadı');
    expect(texts).toContain('BELİRSİZ');
  });
});

describe('counters', () => {
  it('keeps rows that were already settled out of approved and rejected', async () => {
    stubSite({
      pages: {
        'sample/dev': [
          { id: 1, source: 'A', translation: 'B', status: 'current' },
          { id: 2, source: 'C', translation: 'D', status: 'rejected' },
          { id: 3, source: 'E', translation: 'F' },
          { id: 4, source: 'G', translation: 'H' },
        ],
      },
    });
    judge.impl = (request) =>
      Promise.resolve({
        asked: 0,
        reused: 0,
        judgements: request.items.map((item) => ({
          id: item.id,
          verdict: item.id === 2 || item.id === 4 ? 'flagged' : 'exact',
          basis: 'glossary',
          reason: 'r',
        })) as JudgeResult['judgements'],
      });

    const { finished } = await run('apply');

    expect(finished).toMatchObject({
      approved: 1,
      rejected: 1,
      alreadyApproved: 1,
      alreadyRejected: 1,
      rowsProcessed: 4,
    });
    expect(posts).toHaveLength(2);
  });
});

describe('the audit table holds the latest run only', () => {
  it('drops the rows of earlier runs when a new run starts, before it records its own', async () => {
    db.prepare(
      `INSERT INTO queue_actions (run_id, mode, project_path, slug, translation_id, source, translation, action)
       VALUES ('old-run', 'apply', 'wp-plugins/old/stable', 'old', 99, 'Old', 'Eski', 'rejected')`,
    ).run();
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }] } });

    const { started } = await run('apply');

    const { total, rows } = listQueueActions(db);
    expect(rows.every((r) => r.runId === started.runId)).toBe(true);
    expect(total).toBe(1);
    expect(rows.some((r) => r.translationId === 99)).toBe(false);
    // Nothing about the clean-up is logged.
    expect(listSystemLogs(db, { search: 'old-run' }).total).toBe(0);
  });
});

describe('an audit row that cannot be written', () => {
  it('is logged as an error and the run carries on with the remaining rows', async () => {
    stubSite({
      pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }, { id: 2, source: 'C', translation: 'D' }] },
    });
    db.exec('DROP TABLE queue_actions');

    const { finished } = await run('apply');

    expect(finished.phase).toBe('done');
    expect(posts).toHaveLength(2);
    expect(finished.approved).toBe(2);
    const errors = listSystemLogs(db, { category: 'queue_worker', level: 'error' });
    expect(errors.total).toBe(2);
    expect(errors.entries[0]!.message).toMatch(/Denetim kaydı yazılamadı/);
  });
});

describe('stopping between rows', () => {
  it('sends no further POST once the run is stopped after the first row', async () => {
    stubSite({
      pages: {
        'sample/dev': [
          { id: 1, source: 'A', translation: 'B' },
          { id: 2, source: 'C', translation: 'D' },
          { id: 3, source: 'E', translation: 'F' },
        ],
      },
      post: (body) => {
        queueWorkerManager.stop();
        return new Response(
          `<tr class="preview status-${body.get('status')}" row="1-${body.get('translation_id')}"></tr>`,
          { status: 200 },
        );
      },
    });

    await run('apply');

    expect(posts).toHaveLength(1);
    expect(listQueueActions(db).rows.map((r) => r.translationId)).toEqual([1]);
  });
});

describe('a model that cannot be reached', () => {
  it('writes one error and stops instead of walking every queue', async () => {
    stubSite({
      slugs: ['sample', 'other'],
      pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }], 'other/dev': [{ id: 2, source: 'C', translation: 'D' }] },
    });
    judge.impl = (request) =>
      Promise.resolve({
        ...verdictFor(request, 'unknown'),
        unreachable: 'agy did not answer within 120s',
      });

    const { finished } = await run('apply');

    expect(judge.calls).toBe(1);
    expect(finished).toMatchObject({ phase: 'error', running: false });
    expect(finished.error).toMatch(/agy did not answer within 120s/);
    // Its pages may have been read ahead; the walk itself never got to it.
    expect(finished.logs.some((l) => l.text.startsWith('Proje inceleniyor: other'))).toBe(false);
    expect(posts).toHaveLength(0);
    const errors = listSystemLogs(db, { category: 'queue_worker', level: 'error' });
    expect(errors.total).toBe(1);
    expect(errors.entries[0]!.message).toContain(finished.engine);
  });
});

describe('a model that fails on the proposal', () => {
  const twoQueues = (): void =>
    stubSite({
      slugs: ['sample', 'other'],
      pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }], 'other/dev': [{ id: 2, source: 'C', translation: 'D' }] },
    });

  it('halts with one message naming the engine, model and reason', async () => {
    twoQueues();
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'unknown'));
    proposal.impl = () =>
      Promise.reject(new ModelError('Çeviri önerisi alınamadı', 'agy', 'm', 'agy did not answer within 120s'));

    const { finished } = await run('apply');

    expect(finished).toMatchObject({ phase: 'error', running: false });
    expect(finished.error).toBe(
      `Model ulaşılamıyor (${finished.engine}/${finished.model}): agy did not answer within 120s. Çalışma durduruldu.`,
    );
    // Its pages may have been read ahead; the walk itself never got to it.
    expect(finished.logs.some((l) => l.text.startsWith('Proje inceleniyor: other'))).toBe(false);
    expect(posts).toHaveLength(0);
    const errors = listSystemLogs(db, { category: 'queue_worker', level: 'error' });
    expect(errors.total).toBe(1);
    expect(errors.entries[0]!.message).not.toContain('Beklenmeyen');
  });

  it('ends as stopped when the request was aborted', async () => {
    twoQueues();
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'unknown'));
    proposal.impl = () => {
      queueWorkerManager.stop();
      return Promise.reject(new ModelError('x', 'agy', null, 'killed'));
    };

    const { finished } = await run('apply');

    expect(finished).toMatchObject({ phase: 'stopped', running: false });
    expect(listSystemLogs(db, { category: 'queue_worker', level: 'error' }).total).toBe(0);
  });
});

describe('a session that expired mid-run', () => {
  it('logs a single error and stops when no actionable row has a nonce', async () => {
    stubSite({
      pages: {
        'sample/dev': [
          { id: 1, source: 'A', translation: 'B', approve: false, reject: false },
          { id: 2, source: 'C', translation: 'D', approve: false, reject: false },
        ],
      },
    });

    const { finished } = await run('apply');

    expect(finished.phase).toBe('error');
    expect(judge.calls).toBe(0);
    expect(listSystemLogs(db, { category: 'queue_worker', level: 'error' }).total).toBe(1);
    expect(listQueueActions(db).total).toBe(0);
  });

  it('does not apply in dry run, where no nonce is needed', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B', approve: false, reject: false }] } });

    const { finished } = await run('dry_run');

    expect(finished.phase).toBe('done');
  });
});

describe('starting', () => {
  it('refuses when no agent is enabled instead of using the first one', () => {
    db.prepare(`UPDATE ai_agents SET enabled = 0`).run();

    expect(() => queueWorkerManager.start(db, { pauseMs: 0 })).toThrow(/Etkin bir yapay zekâ aracı yok/);
    expect(queueWorkerManager.getState().running).toBe(false);
  });

  it('reports the engine and model it will judge with', () => {
    stubSite({});
    db.prepare(`UPDATE ai_agents SET enabled = 0`).run();
    db.prepare(`UPDATE ai_agents SET enabled = 1, model = 'm-1' WHERE id = 'claude'`).run();

    const state = queueWorkerManager.start(db, { pauseMs: 0, family: 'plugin' });

    expect(state).toMatchObject({ engine: 'claude', model: 'm-1' });
  });
});

describe('worker lifecycle', () => {
  it('refuses to start while the stopped run is still unwinding, and never lets it touch a new run', async () => {
    let release: (r: Response) => void = () => {};
    vi.stubGlobal(
      'fetch',
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    const first = queueWorkerManager.start(db, { pauseMs: 0, family: 'plugin' });
    const stopped = queueWorkerManager.stop();

    // stop() reports running:false at once, as before…
    expect(stopped).toMatchObject({ running: false, phase: 'stopped' });
    // …but the old loop has not returned, so a new start is refused.
    expect(() => queueWorkerManager.start(db, { pauseMs: 0 })).toThrow(/sonlanıyor/);

    release(new Response(listing([]), { status: 200 }));
    await settle();

    stubSite({});
    const second = queueWorkerManager.start(db, { pauseMs: 0, family: 'plugin' });
    expect(second.runId).not.toBe(first.runId);
    await settle();
  });

  it('keeps each run’s counters and logs in its own state object', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }] } });
    const a = queueWorkerManager.start(db, { pauseMs: 0, family: 'plugin' });
    await settle();
    const aFinal = queueWorkerManager.getState();

    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'A', translation: 'B' }] } });
    const b = queueWorkerManager.start(db, { pauseMs: 0, family: 'plugin' });
    await settle();
    const bFinal = queueWorkerManager.getState();

    expect(a.runId).not.toBe(b.runId);
    expect(aFinal.approved).toBe(1);
    expect(bFinal.approved).toBe(1);
    expect(bFinal.runId).toBe(b.runId);
  });
});

describe('the scanner reports what it skipped', () => {
  it('warns on a project that answered 503, and on a listing that parsed to nothing', async () => {
    stubSite({ slugs: ['sample'], projectStatus: { 'sample': 503 } });
    await run('dry_run');
    let warns = listSystemLogs(db, { category: 'queue_worker', level: 'warn' }).entries.map((e) => e.message);
    expect(warns.some((m) => m.includes('HTTP 503') && m.includes('sample'))).toBe(true);

    stubSite({ slugs: [] });
    await run('dry_run');
    warns = listSystemLogs(db, { category: 'queue_worker', level: 'warn' }).entries.map((e) => e.message);
    expect(warns.some((m) => m.includes('ayrıştırılamadı'))).toBe(true);
  });
});

/**
 * A queue that pages the way GlotPress does: `pageSize` rows per `?page=N`, a
 * `div.paging` with a next link while more rows follow, and a row leaving the
 * list when the status POST for it arrives (so the rows behind it shift forward).
 */
const stubPagedQueue = (
  rows: RowSpec[],
  pageSize: number,
): { remaining: () => number[]; queueFetches: () => string[] } => {
  let waiting = [...rows];
  const base = `${ORIGIN}/projects/wp-plugins/sample/dev/tr/default/`;
  const queueFetches: string[] = [];
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    fetched.push(url);
    if (init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      posts.push(body.toString());
      const id = Number(body.get('translation_id'));
      waiting = waiting.filter((r) => r.id !== id);
      return Promise.resolve(
        new Response(`<tr class="preview status-${body.get('status')}" row="1-${id}"></tr>`, { status: 200 }),
      );
    }
    if (url.includes('?filter=strings-waiting-and-fuzzy')) {
      return Promise.resolve(new Response(listing(['sample']), { status: 200 }));
    }
    if (url.includes('/locale/tr/default/wp-plugins/')) {
      return Promise.resolve(new Response(detail('sample'), { status: 200 }));
    }
    queueFetches.push(url);
    const n = Number(new URL(url).searchParams.get('page') ?? '1');
    const slice = waiting.slice((n - 1) * pageSize, n * pageSize);
    const more = waiting.length > n * pageSize;
    const paging = more
      ? `<div class="paging"><a class="next" href="${base}?filters%5Btranslated%5D=yes&amp;filters%5Bstatus%5D=waiting&amp;page=${n + 1}">Next</a></div>`
      : '';
    return Promise.resolve(new Response(`${queuePage(slice)}${paging}`, { status: 200 }));
  });
  return { remaining: () => waiting.map((r) => r.id), queueFetches: () => queueFetches };
};

const numbered = (count: number): RowSpec[] =>
  Array.from({ length: count }, (_, i) => ({ id: i + 1, source: `S${i + 1}`, translation: `T${i + 1}` }));

describe('paging a queue that shrinks as it is worked', () => {
  const emptyPageWarning = (): boolean =>
    listSystemLogs(db, { category: 'queue_worker', level: 'warn' }).entries.some((e) =>
      e.message.includes('sayfada satır bulunamadı'),
    );

  it('approves every row exactly once when each page empties out from under the walk', async () => {
    const site = stubPagedQueue(numbered(8), 3);
    const { started, finished } = await run('apply');

    const { rows, total } = listQueueActions(db, { runId: started.runId });
    expect(total).toBe(8);
    expect(rows.map((r) => r.translationId).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(rows.every((r) => r.action === 'approved')).toBe(true);
    expect(posts).toHaveLength(8);
    expect(new Set(posts).size).toBe(8);
    expect(site.remaining()).toEqual([]);
    expect(finished.approved).toBe(8);
    expect(finished.rowsProcessed).toBe(8);
    expect(finished.rowsTotal).toBe(8);
    expect(emptyPageWarning()).toBe(false);
  });

  it('decides every row exactly once when only some are acted on and the rest stay queued', async () => {
    // Even ids are judged unsuitable and left (auto reject off); odd ids are approved.
    judge.impl = (request) =>
      Promise.resolve({
        asked: 0,
        reused: 0,
        judgements: request.items.map((item) => ({
          id: item.id,
          verdict: item.id % 2 === 0 ? ('flagged' as const) : ('exact' as const),
          basis: item.id % 2 === 0 ? ('model' as const) : ('glossary' as const),
          reason: 'x',
        })),
      });
    const site = stubPagedQueue(numbered(8), 3);
    const started = queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin', autoReject: false });
    await settle();

    const { rows, total } = listQueueActions(db, { runId: started.runId });
    expect(total).toBe(8);
    expect(rows.map((r) => r.translationId).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    for (const r of rows) {
      expect(r.action).toBe(r.translationId % 2 === 0 ? 'left_rejectable' : 'approved');
    }
    expect(posts).toHaveLength(4);
    expect(site.remaining()).toEqual([2, 4, 6, 8]);
    expect(queueWorkerManager.getState().rowsProcessed).toBe(8);
    expect(emptyPageWarning()).toBe(false);
  });

  it('follows the next links, fetching each page once, when nothing is removed', async () => {
    const site = stubPagedQueue(numbered(7), 3);
    const { started } = await run('dry_run');

    const { rows, total } = listQueueActions(db, { runId: started.runId });
    expect(total).toBe(7);
    expect(new Set(rows.map((r) => r.translationId)).size).toBe(7);
    expect(posts).toHaveLength(0);
    const urls = site.queueFetches();
    // Each page is read once ahead of the walk and once by it.
    expect(urls).toHaveLength(6);
    expect(new Set(urls).size).toBe(3);
  });

  it('follows the next links when every row is left in the queue in apply mode', async () => {
    const site = stubPagedQueue(numbered(7), 3);
    const started = queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin', autoApprove: false });
    await settle();

    const { rows, total } = listQueueActions(db, { runId: started.runId });
    expect(total).toBe(7);
    expect(rows.every((r) => r.action === 'left_approvable')).toBe(true);
    expect(posts).toHaveLength(0);
    // Each page is read once ahead of the walk and once by it.
    expect(site.queueFetches()).toHaveLength(6);
    expect(site.remaining()).toHaveLength(7);
  });

  it('still warns when a target\'s first fetch has no rows although some were reported', async () => {
    stubPagedQueue([], 3);
    await run('apply');
    expect(emptyPageWarning()).toBe(true);
  });

  it('does not warn when the queue simply runs dry after the rows were worked', async () => {
    stubPagedQueue(numbered(3), 3);
    await run('apply');
    expect(emptyPageWarning()).toBe(false);
  });
});

describe('gathering fresh rows while left rows pile up on the first page', () => {
  /** One row in ten is approved, the rest are left in the queue. */
  const mostlyLeft = (sizes: number[]) => (request: JudgeRequest): Promise<JudgeResult> => {
    sizes.push(request.items.length);
    return Promise.resolve({
      asked: 0,
      reused: 0,
      judgements: request.items.map((item) => ({
        id: item.id,
        verdict: item.id % 10 === 0 ? ('exact' as const) : ('flagged' as const),
        basis: item.id % 10 === 0 ? ('glossary' as const) : ('model' as const),
        reason: 'x',
      })),
    });
  };

  it('judges about 50 unseen rows each cycle and decides every row once', async () => {
    const sizes: number[] = [];
    judge.impl = mostlyLeft(sizes);
    const site = stubPagedQueue(numbered(260), 50);
    const started = queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin', autoReject: false });
    await settle();

    expect(sizes.slice(0, -1).every((size) => size >= 50)).toBe(true);
    expect(sizes.length).toBeLessThanOrEqual(5);
    expect(sizes.reduce((a, b) => a + b, 0)).toBe(260);
    expect(listQueueActions(db, { runId: started.runId }).total).toBe(260);
    expect(posts).toHaveLength(26);
    expect(new Set(posts).size).toBe(26);
    expect(site.remaining()).toHaveLength(234);
    expect(queueWorkerManager.getState()).toMatchObject({ rowsProcessed: 260, rowsTotal: 260, phase: 'done' });
  });

  it('gathers whole short pages until there are about 50 rows', async () => {
    const sizes: number[] = [];
    judge.impl = mostlyLeft(sizes);
    stubPagedQueue(numbered(120), 20);
    await run('dry_run');

    expect(sizes).toEqual([60, 60]);
  });
});

describe('updating unsuitable rows with the proposal', () => {
  const start = async (config: Record<string, unknown>) => {
    queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, family: 'plugin', ...config });
    await settle();
    return queueWorkerManager.getState();
  };
  const saved = (body: URLSearchParams): Response =>
    new Response(JSON.stringify({ [body.get('original_id')!]: '<tr class="preview status-current" row="1-9"></tr>' }), { status: 200 });

  it('saves the proposal as a new translation and rejects nothing', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok', save: true }] }, post: saved });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true });

    expect(posts).toHaveLength(1);
    const body = new URLSearchParams(posts[0]);
    expect(body.get('original_id')).toBe('1001');
    expect(body.getAll('translation[1001][]')).toEqual(['Doğrusu']);
    expect(body.get('_gp_route_nonce')).toBe('s1');
    expect(body.has('status')).toBe(false);
    // The save went to the editor URL; the page is then fetched again, nothing else is sent.
    expect(fetched).toContain(QUEUE);
    expect(fetched.at(-1)).toContain(`${QUEUE}?`);
    expect(state.updated).toBe(1);
    expect(state.rejected).toBe(0);
    const [action] = listQueueActions(db).rows;
    expect(action).toMatchObject({ action: 'updated', proposal: 'Doğrusu', translation: 'Yok' });
  });

  it('leaves a row that has no proposal or whose proposal equals the submission', async () => {
    stubSite({
      pages: {
        'sample/dev': [
          { id: 1, source: 'Save', translation: 'Yok', save: true },
          { id: 2, source: 'Cancel', translation: 'Doğrusu', save: true },
        ],
      },
      post: saved,
    });
    judge.impl = (request) =>
      Promise.resolve({
        asked: 0,
        reused: 0,
        judgements: request.items.map((item) => ({
          id: item.id,
          verdict: 'flagged' as const,
          basis: 'check' as const,
          reason: 'bozuk',
          ...(item.id === 2 ? { proposal: 'Doğrusu' } : {}),
        })),
      });

    const state = await start({ autoUpdate: true });

    expect(posts).toHaveLength(0);
    expect(state.updated).toBe(0);
    expect(state.rejected).toBe(0);
    expect(state.skipped).toBe(2);
    expect(listQueueActions(db).rows.map((row) => row.action)).toEqual(['left_rejectable', 'left_rejectable']);
  });

  it('treats a 200 without the saved row ("Identical ... already exists.") as an error', async () => {
    stubSite({
      pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok', save: true }] },
      post: () => new Response('Identical current translation already exists.', { status: 200 }),
    });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true });

    expect(state.updated).toBe(0);
    const [action] = listQueueActions(db).rows;
    expect(action?.action).toBe('update_error');
    expect(action?.httpError).toContain('Identical current translation');
  });

  it('approves an existing waiting proposal after the duplicate response', async () => {
    const rows: RowSpec[] = [{ id: 1, source: 'Save', translation: 'Yok', save: true }];
    stubSite({
      pages: { 'sample/dev': rows },
      post: (body) => {
        if (body.has('original_id')) {
          rows.splice(0, rows.length, { id: 2, originalId: 1001, source: 'Save', translation: 'Doğrusu' });
          return new Response('<p>Identical current or waiting translation already exists.</p>', { status: 200 });
        }
        rows.splice(0);
        return new Response('<tr class="preview status-current" row="1001-2"></tr>', { status: 200 });
      },
    });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true });

    expect(state.updated).toBe(1);
    expect(fetched.some((url) => new URL(url).searchParams.get('filters[original_id]') === '1001' && new URL(url).searchParams.get('filters[status]') === 'either')).toBe(true);
    expect(posts).toHaveLength(2);
    expect(new URLSearchParams(posts[1]).get('translation_id')).toBe('2');
    expect(new URLSearchParams(posts[1]).get('status')).toBe('current');
    expect(listQueueActions(db).rows.map((action) => action.action)).toEqual(['updated']);
  });

  it('approves a matching fuzzy sibling without a save', async () => {
    const sibling = { id: 2, originalId: 1001, source: 'Save', translation: 'doğrusu', status: 'fuzzy' };
    stubSite({
      pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok' }] },
      history: () => [sibling],
    });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));
    expect((await start({ autoUpdate: true })).updated).toBe(1);
    expect(posts).toHaveLength(1);
    expect(new URLSearchParams(posts[0]).get('translation_id')).toBe('2');
  });

  it.each(['current', 'waiting'])('checks %s history after a duplicate even when stopped, without another POST', async (status) => {
    let duplicate = false;
    stubSite({
      pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok', save: true }] },
      post: () => {
        duplicate = true;
        return new Response('Identical current or waiting translation already exists.');
      },
      history: (signal) => {
        if (!duplicate) return [];
        queueWorkerManager.stop();
        signal?.throwIfAborted();
        return [{ id: 2, originalId: 1001, source: 'Save', translation: 'Doğrusu', status }];
      },
    });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));
    const state = await start({ autoUpdate: true });
    expect(state.updated).toBe(status === 'current' ? 1 : 0);
    expect(posts).toHaveLength(1);
    expect(listQueueActions(db).rows[0]?.action).toBe(status === 'current' ? 'updated' : 'left_rejectable');
  });

  it('does not count a saved row that did not become current', async () => {
    stubSite({
      pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok', save: true }] },
      post: (body) =>
        new Response(JSON.stringify({ [body.get('original_id')!]: '<tr class="preview status-waiting"></tr>' }), { status: 200 }),
    });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true });

    expect(state.updated).toBe(0);
    expect(listQueueActions(db).rows[0]?.action).toBe('update_error');
  });

  it('reports a missing save nonce and sends nothing', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok' }] }, post: saved });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true });

    expect(posts).toHaveLength(0);
    expect(state.updated).toBe(0);
    expect(listQueueActions(db).rows[0]?.action).toBe('update_failed');
  });

  it('only lists the candidate in a dry run', async () => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok' }] } });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));

    const state = await start({ autoUpdate: true, mode: 'dry_run' });

    expect(posts).toHaveLength(0);
    expect(state.updated).toBe(1);
    expect(listQueueActions(db).rows[0]?.action).toBe('candidate_update');
  });
});

describe('persisted progress and resume', () => {
  /** A queue that shrinks as rows are decided upstream. */
  const live = (rows: RowSpec[], hooks: { beforeAnswer?: (id: number) => Response | void } = {}) => {
    const site: Site = {
      pages: { 'sample/dev': rows },
      post: (body) => {
        const id = Number(body.get('translation_id'));
        const forced = hooks.beforeAnswer?.(id);
        if (forced) return forced;
        site.pages!['sample/dev'] = site.pages!['sample/dev']!.filter((r) => r.id !== id);
        return new Response(`<tr class="preview status-${body.get('status')}" row="1-${id}"></tr>`);
      },
    };
    stubSite(site);
    return site;
  };
  const three = (): RowSpec[] => [
    { id: 1, source: 'Save', translation: 'Kaydet' },
    { id: 2, source: 'Cancel', translation: 'İptal' },
    { id: 3, source: 'Close', translation: 'Kapat' },
  ];
  const start = async (config: Record<string, unknown> = {}) => {
    queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, cooldownMs: 1, family: 'plugin', ...config });
    await settle();
    return queueWorkerManager.getState();
  };
  const resume = async (requested: Record<string, string> = {}, on: Db = db) => {
    queueWorkerManager.resume(on, requested);
    await settle();
    return queueWorkerManager.getState();
  };
  const view = (on: Db = db) => readPipeline(on, 'queue', { limit: 50, offset: 0 });
  const postedIds = () => posts.map((value) => Number(new URLSearchParams(value).get('translation_id')));
  const audited = (on: Db = db) => listQueueActions(on, {}).rows.map((r) => [r.translationId, r.action]).sort();

  it('records projects and one row per queue, and the counters', async () => {
    live(three());
    const state = await start();

    const { run, projects } = view();
    expect(run).toMatchObject({ id: state.runId, status: 'done', resumable: false });
    expect(run!.config).toMatchObject({ mode: 'apply', autoApprove: true, autoReject: true, family: 'plugin' });
    expect(JSON.stringify(run)).not.toContain('real_cookie');
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ projectPath: 'wp-plugins/sample', status: 'done', approved: 3, sent: 3, percent: 100 });
    expect(projects[0]!.percentAfter).toBeNull();
    expect(projects[0]!.subProjects).toMatchObject([
      { projectPath: 'wp-plugins/sample/dev', queueStatus: 'waiting', status: 'sent', waiting: 2, workDone: 3, workTotal: 3 },
    ]);
  });

  it('never lets the percentage pass 100 when the queue holds more rows than the listing said', async () => {
    live(three()); // the sub-project table says 2
    await start();
    const project = view().projects[0]!;
    expect(project.workDone).toBe(3);
    expect(project.workTotal).toBeGreaterThanOrEqual(project.workDone);
    expect(project.percent).toBeLessThanOrEqual(100);
  });

  it('after a stop: sends and audits no decided row again, and carries the counters on', async () => {
    let stopAt: number | undefined = 1;
    live(three(), { beforeAnswer: (id) => void (id === stopAt && queueMicrotask(() => queueWorkerManager.stop())) });
    const first = await start({ pauseMs: 5 });
    expect(first.phase).toBe('stopped');
    expect(view().run).toMatchObject({ status: 'stopped', resumable: true });
    expect(view().projects[0]!.status).toBe('queued');
    expect(audited()).toEqual([[1, 'approved']]);

    stopAt = undefined;
    const state = await resume();

    expect(state).toMatchObject({ runId: first.runId, phase: 'done', approved: 3, rowsProcessed: 3 });
    expect(postedIds()).toEqual([1, 2, 3]);
    expect(audited()).toEqual([[1, 'approved'], [2, 'approved'], [3, 'approved']]);
    expect(view().projects[0]).toMatchObject({ status: 'done', approved: 3, percent: 100 });
  });

  it('retries a row that errored, and does not judge again the ones it left', async () => {
    let fail = true;
    live(three(), { beforeAnswer: (id) => (id === 2 && fail ? new Response('boom', { status: 403 }) : undefined) });
    judge.impl = (request) =>
      Promise.resolve({
        asked: 0,
        reused: 0,
        judgements: request.items.map((item) => ({
          id: item.id,
          verdict: item.id === 3 ? ('flagged' as const) : ('exact' as const),
          basis: 'glossary' as const,
          reason: 'x',
        })),
      });
    await start({ autoReject: false });
    expect(view().projects[0]).toMatchObject({ status: 'failed', approved: 1, left: 1 });
    expect(view().run).toMatchObject({ status: 'done', resumable: true });

    fail = false;
    posts.length = 0;
    const judged: number[] = [];
    const before = judge.impl;
    judge.impl = (request) => {
      judged.push(...request.items.map((i) => i.id));
      return before(request);
    };
    await resume();

    expect(judged).toEqual([2]);
    expect(postedIds()).toEqual([2]);
    expect(audited().filter(([id]) => id === 3)).toEqual([[3, 'left_rejectable']]);
    expect(view().projects[0]).toMatchObject({ status: 'done', approved: 2, left: 1, percent: 100 });
  });

  it('after a crash with a write in flight: that row is never sent again and the project is unverified', async () => {
    let crash: Db | undefined;
    let crashDir = '';
    live(three(), {
      beforeAnswer: (id) => {
        if (id !== 2 || crash) return;
        crashDir = mkdtempSync(join(tmpdir(), 'wpt-crash-'));
        writeFileSync(join(crashDir, 'db.sqlite'), db.serialize());
        crash = openDb(join(crashDir, 'db.sqlite'));
      },
    });
    await start();
    const copy = crash!;
    resetInterruptedRun(copy, 'queue');
    expect(view(copy).run).toMatchObject({ status: 'stopped', resumable: true });
    expect(view(copy).projects[0]!.subProjects[0]!.status).toBe('unverified');

    live(three().slice(1)); // upstream still lists row 2
    posts.length = 0;
    await resume({}, copy);

    expect(postedIds()).toEqual([3]);
    expect(view(copy).projects[0]!.status).toBe('unverified');
    expect(view(copy).run!.resumable).toBe(false);
    copy.close();
    rmSync(crashDir, { recursive: true, force: true });
  });

  it('marks a project with nothing pending any more as done', async () => {
    live(three(), { beforeAnswer: () => new Response('boom', { status: 403 }) });
    await start();
    expect(view().projects[0]!.status).toBe('failed');

    // The project left the waiting list, and its own page agrees.
    stubSite({ slugs: ['other'], detail: nothingPending });
    posts.length = 0;
    const state = await resume();

    expect(state.phase).toBe('done');
    expect(posts).toEqual([]);
    expect(view().projects[0]).toMatchObject({ status: 'done', note: 'Bekleyen girdi kalmadı.' });
  });

  it('keeps a project whose page cannot be read for another resume', async () => {
    live(three(), { beforeAnswer: () => new Response('boom', { status: 403 }) });
    await start();
    stubSite({ projectStatus: { sample: 502 } });
    await resume();
    expect(view().projects[0]!.status).toBe('failed');
    expect(view().run!.resumable).toBe(true);
  });

  it('resumes with another tool, keeping the other options', async () => {
    judge.impl = () => Promise.reject(new ModelError('yok', 'claude', null, 'kota doldu'));
    live(three());
    await start({ engine: 'claude', autoReject: false });
    expect(view().run).toMatchObject({ status: 'error', resumable: true });

    judge.impl = (request) => Promise.resolve(verdictFor(request, 'exact'));
    const state = await resume({ engine: 'codex' });

    const model = (db.prepare(`SELECT model FROM ai_agents WHERE id = 'codex'`).get() as { model: string }).model;
    expect(state).toMatchObject({ engine: 'codex', model, approved: 3 });
    expect(view().run!.config).toMatchObject({ engine: 'codex', autoReject: false, mode: 'apply' });
  });

  it('refuses when there is nothing to resume, the tool is off, or a run is going', async () => {
    expect(() => queueWorkerManager.resume(db)).toThrow('Sürdürülecek bir kuyruk çalışması yok.');
    live(three());
    await start();
    expect(() => queueWorkerManager.resume(db)).toThrow('Sürdürülecek bir kuyruk çalışması yok.');

    judge.impl = () => Promise.reject(new ModelError('yok', 'claude', null, 'kota'));
    live(three());
    await start({ engine: 'claude' });
    db.prepare(`UPDATE ai_agents SET enabled = 0 WHERE id = 'claude'`).run();
    expect(() => queueWorkerManager.resume(db)).toThrow('artık etkin değil');

    judge.impl = () => new Promise(() => undefined);
    queueWorkerManager.resume(db, { engine: 'codex' });
    expect(() => queueWorkerManager.resume(db)).toThrow(/çalışıyor/);
  });

  it('stays unverified through a second stop', async () => {
    live(three());
    await start({ autoApprove: false });
    // As a restart leaves it: one write unknown, the project to be taken up again.
    const { id } = view().run!;
    db.prepare(`UPDATE pipeline_subprojects SET status = 'unverified'`).run();
    db.prepare(`UPDATE pipeline_projects SET status = 'queued'`).run();
    db.prepare(`INSERT INTO pipeline_unknown VALUES (?, 1)`).run(id);
    db.prepare(`DELETE FROM queue_actions`).run();

    judge.impl = () => {
      queueWorkerManager.stop();
      return Promise.reject(new Error('stopped'));
    };
    await resume();

    expect(view().projects[0]!.subProjects[0]!.status).toBe('unverified');
  });

  /** As Node reports a lost connection: the code is in the cause. */
  const dropped = (): TypeError =>
    new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) });

  it('survives page reads whose connection drops once', async () => {
    live(three());
    const site = globalThis.fetch;
    const failed = new Set<string>();
    vi.stubGlobal('fetch', (url: string, init?: RequestInit) => {
      if ((init?.method ?? 'GET') === 'GET' && !failed.has(url)) {
        failed.add(url);
        return Promise.reject(dropped());
      }
      return site(url, init);
    });
    const state = await start();
    expect(failed.size).toBeGreaterThan(1);
    expect(state).toMatchObject({ phase: 'done', approved: 3 });
    expect(state.logs.filter((l) => l.level === 'error')).toEqual([]);
  });

  const nothingPending = (slug: string): string => detail(slug).replace('waiting">2<', 'waiting">0<');
  const rowsSent = () => postedIds().filter((id) => id === 1).length;

  it.each([
    ['the connection drops', () => Promise.reject(new TypeError('fetch failed'))],
    ['the connection is reset', () => Promise.reject(dropped())],
    ['the server answers 500', () => new Response('boom', { status: 500 })],
    ['a 200 holds no confirming row', () => new Response('<p>ok</p>', { status: 200 })],
    ['the request times out', () => Promise.reject(new DOMException('timed out', 'TimeoutError'))],
  ] as const)('never re-sends an approval when %s', async (_name, answer) => {
    stubSite({ pages: { 'sample/dev': three().slice(0, 1) }, post: answer });
    await start();
    expect(audited()).toEqual([[1, 'approve_indeterminate']]);
    expect(db.prepare(`SELECT translation_id AS id FROM pipeline_unknown`).all()).toEqual([{ id: 1 }]);
    expect(view().projects[0]).toMatchObject({ status: 'unverified' });
    expect(view().run!.resumable).toBe(false);
    expect(rowsSent()).toBe(1);
  });

  it('keeps an explicit refusal as an error a resume retries', async () => {
    stubSite({ pages: { 'sample/dev': three().slice(0, 1) }, post: () => new Response('no', { status: 403 }) });
    await start();
    expect(audited()).toEqual([[1, 'approve_error']]);
    expect(db.prepare(`SELECT count(*) AS n FROM pipeline_unknown`).get()).toEqual({ n: 0 });
    await resume();
    expect(rowsSent()).toBe(2);
  });

  it.each([
    ['dropped', 'update_indeterminate', () => Promise.reject(new TypeError('fetch failed'))],
    ['refused', 'update_error', () => new Response('no', { status: 403 })],
  ] as const)('audits a save whose connection was %s as %s', async (_name, action, answer) => {
    stubSite({ pages: { 'sample/dev': [{ id: 1, source: 'Save', translation: 'Yok', save: true }] }, post: answer });
    judge.impl = (request) => Promise.resolve(verdictFor(request, 'flagged'));
    await start({ autoReject: false, autoUpdate: true });
    expect(audited()).toEqual([[1, action]]);
  });

  it.each([
    ['the sending state', `BEFORE INSERT ON pipeline_unknown`],
    ['the project row', `BEFORE INSERT ON pipeline_projects`],
  ])('sends nothing and halts once when %s cannot be stored', async (_name, when) => {
    live(three());
    db.exec(`CREATE TRIGGER refuse ${when} BEGIN SELECT RAISE(FAIL, 'disk full'); END`);
    const state = await start();
    expect(posts).toEqual([]);
    expect(state).toMatchObject({ phase: 'error', running: false, approved: 0 });
    expect(state.error).toContain('gönderilmedi');
    const errors = state.logs.filter((l) => l.level === 'error' && !l.text.includes('İlerleme kaydı'));
    expect(errors).toHaveLength(1);
    expect(listQueueActions(db).rows.filter((r) => r.action.endsWith('_error'))).toEqual([]);
  });

  it.each(['replaceRun', 'reopenRun'])('does not begin when %s fails', async (which) => {
    live(three(), { beforeAnswer: () => new Response('no', { status: 403 }) });
    await start();
    const calls = judge.calls;
    const kept = listQueueActions(db).total;
    const before = view().run;
    expect(kept).toBeGreaterThan(0);
    db.exec(`CREATE TRIGGER refuse BEFORE ${which === 'replaceRun' ? 'INSERT' : 'UPDATE'} ON pipeline_runs BEGIN SELECT RAISE(FAIL, 'disk full'); END`);
    expect(() => (which === 'replaceRun' ? queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0 }) : queueWorkerManager.resume(db))).toThrow(
      'Çalışma kaydı yazılamadı',
    );
    expect(queueWorkerManager.getState().running).toBe(false);
    expect(judge.calls).toBe(calls);
    expect(listQueueActions(db).total).toBe(kept);
    expect(view().run).toEqual(before);
  });

  it('does not take a project page without a stats table for "nothing pending"', async () => {
    live(three(), { beforeAnswer: () => new Response('no', { status: 403 }) });
    await start();
    stubSite({ detail: () => '<main>Bakımdayız</main>' });
    await resume();
    expect(view().projects[0]).toMatchObject({ status: 'failed' });
    expect(view().run!.resumable).toBe(true);
  });

  it.each([
    ['processes what its own page says is pending', undefined, [1, 2, 3], 'done'],
    ['is done when its own page shows zeros', nothingPending, [], 'done'],
  ] as const)('a project missing from an empty family list %s', async (_name, page, sent, status) => {
    live(three(), { beforeAnswer: () => new Response('no', { status: 403 }) });
    await start();
    stubSite({ slugs: [], pages: { 'sample/dev': three() }, ...(page ? { detail: page } : {}) });
    posts.length = 0;
    await resume();
    expect(postedIds()).toEqual(sent);
    expect(view().projects[0]).toMatchObject({ status });
  });

  it('records a large scan without preparing statements per project', async () => {
    const { addProjects, recordQueueTargets, replaceRun, storedProjects } = await import('../src/db/pipeline.ts');
    replaceRun(db, { id: 'big', kind: 'queue', config: {} });
    const projects = Array.from({ length: 200 }, (_, i) => ({ projectPath: `wp-plugins/p${i}`, family: 'plugin' as const, slug: `p${i}`, name: `p${i}`, url: 'u' }));
    addProjects(db, 'big', projects);
    const prepare = vi.spyOn(db, 'prepare');
    recordQueueTargets(
      db,
      storedProjects(db, 'big').map((p) => ({ projectId: p.id, queues: [{ path: `${p.projectPath}/dev`, queueStatus: 'waiting' as const, count: 3 }] })),
    );
    expect(prepare.mock.calls.length).toBeLessThan(15);
    prepare.mockRestore();
    expect(readPipeline(db, 'queue', { limit: 1, offset: 0 }).projects[0]).toMatchObject({ workTotal: 3, stringsTotal: 3 });
  });

  it('fails a project missing from the list whose own page cannot be read', async () => {
    live(three(), { beforeAnswer: () => new Response('no', { status: 403 }) });
    await start();
    stubSite({ slugs: [], detail: () => '<main>Bakımdayız</main>' });
    await resume();
    expect(view().projects[0]).toMatchObject({ status: 'failed' });
    expect(view().run!.resumable).toBe(true);
  });
});

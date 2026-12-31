import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { listQueueActions } from '../src/wporg/queueActions.ts';
import { wporgFetch } from '../src/wporg/limiter.ts';
import { scanQueueTargets } from '../src/wporg/scanner.ts';
import type { JudgeRequest, JudgeResult } from '../src/server/judge.ts';

const judge = vi.hoisted(() => ({
  verdict: 'exact' as 'exact' | 'flagged',
  before: (): Promise<unknown> => Promise.resolve(),
}));

vi.mock('../src/server/judge.ts', async (original) => ({
  ...(await original<typeof import('../src/server/judge.ts')>()),
  judgeSubmissions: async (_db: unknown, request: JudgeRequest): Promise<JudgeResult> => {
    await judge.before();
    return {
      asked: 0,
      reused: 0,
      judgements: request.items.map((item) => ({
        id: item.id,
        verdict: judge.verdict,
        basis: 'glossary',
        reason: 'neden',
        ...(judge.verdict === 'flagged' ? { proposal: 'Doğrusu' } : {}),
      })),
    };
  },
}));

vi.mock('../src/server/propose.ts', async (original) => ({
  ...(await original<typeof import('../src/server/propose.ts')>()),
  proposeTranslations: (_db: unknown, request: { items: { id: number }[] }) =>
    Promise.resolve({
      proposals: request.items.map((item) => ({ id: item.id, translation: 'Doğrusu', from: 'model' })),
      asked: request.items.length,
      reused: 0,
    }),
}));

const { queueWorkerManager } = await import('../src/wporg/queueWorker.ts');

type Kind = 'list' | 'detail' | 'page' | 'history' | 'approve' | 'save';

/** What the next requests of a kind answer with before the site behaves again. */
let forced: Partial<Record<Kind, number>>;
let seen: Kind[];
/** The GlotPress answer to the save after the forced ones. */
let saveAnswer: (originalId: string) => string;
/** History rows, once a save has been attempted. */
let history: string;
let onHistory: () => void;

const row = (id: number, status = 'waiting', translation = 'Kaydet'): string =>
  `<tr class="preview status-${status}" row="${id + 1000}-${id}">
     <td class="original"><span class="original-text">Source ${id}</span></td>
     <td class="translation"><span class="translation-text">${translation}</span></td>
     <td><button class="approve" data-nonce="a${id}">+</button><button class="reject" data-nonce="r${id}">-</button></td></tr>
   <tr class="editor" row="${id + 1000}-${id}"><td><button class="translation-actions__save" data-nonce="s${id}">Save</button></td></tr>`;

const kindOf = (url: string, init?: RequestInit): Kind => {
  if (init?.method === 'POST') return new URLSearchParams(String(init.body)).has('status') ? 'approve' : 'save';
  if (url.includes('strings-waiting-and-fuzzy')) return 'list';
  if (url.includes('/locale/')) return 'detail';
  return new URL(url).searchParams.has('filters[original_id]') ? 'history' : 'page';
};

const stubSite = (): void => {
  vi.stubGlobal('fetch', (input: string, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith('/limit-me')) {
      return Promise.resolve(new Response('', { status: 429, headers: { 'retry-after': '60' } }));
    }
    const kind = kindOf(url, init);
    seen.push(kind);
    if ((forced[kind] ?? 0) > 0) {
      forced[kind]! -= 1;
      return Promise.resolve(new Response('slow down', { status: 429 }));
    }
    const body = new URLSearchParams(String(init?.body ?? ''));
    let text: string;
    if (kind === 'approve') {
      text = `<tr class="preview status-${body.get('status')}" row="1-${body.get('translation_id')}"></tr>`;
    } else if (kind === 'save') {
      text = saveAnswer(body.get('original_id')!);
    } else if (kind === 'list') {
      text = `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-plugins/sample/">sample</a></div></div>`;
    } else if (kind === 'detail') {
      text = `<table><tr><td class="set-name"><a href="/projects/wp-plugins/sample/dev/tr/default/">Dev</a></td>
        <td class="stats fuzzy">0</td><td class="stats waiting">2</td></tr></table>`;
    } else if (kind === 'history') {
      onHistory();
      text = `<table>${seen.includes('save') ? history : ''}</table>`;
    } else {
      text = `<table>${row(1)}${row(2)}</table>`;
    }
    return Promise.resolve(new Response(text));
  });
};

/** Puts the shared cooldown in force, as another flow's 429 would. */
const limit = (): Promise<unknown> => wporgFetch('https://translate.wordpress.org/limit-me');

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
  setAppSetting(db, 'wporg_cookie', 'real_cookie');
  forced = {};
  seen = [];
  judge.verdict = 'exact';
  judge.before = () => Promise.resolve();
  saveAnswer = (originalId) => JSON.stringify({ [originalId]: '<tr class="preview status-current"></tr>' });
  history = '';
  onHistory = () => {};
  stubSite();
});

afterEach(async () => {
  queueWorkerManager.stop();
  await queueWorkerManager.whenIdle();
  vi.unstubAllGlobals();
});

type Options = { autoUpdate?: boolean; autoReject?: boolean };
const start = (options: Options = {}): void => {
  queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, cooldownMs: 1, family: 'plugin', ...options });
};
const run = async (options: Options = {}) => {
  start(options);
  await queueWorkerManager.whenIdle();
  return queueWorkerManager.getState();
};
const actions = (): string[] => listQueueActions(db).rows.map((r) => r.action).sort();
const count = (kind: Kind): number => seen.filter((k) => k === kind).length;
const errors = () => listSystemLogs(db, { category: 'queue_worker', level: 'error' });
const waits = (state: ReturnType<typeof queueWorkerManager.getState>): number =>
  state.logs.filter((l) => l.level === 'warn' && l.text.includes('istek sınırı (429)')).length;

const WRITES = [
  { name: 'approve POST', kind: 'approve', options: {}, verdict: 'exact', done: 'approved', failed: 'approve_error' },
  { name: 'reject POST', kind: 'approve', options: { autoReject: true }, verdict: 'flagged', done: 'rejected', failed: 'reject_error' },
  { name: 'save POST', kind: 'save', options: { autoUpdate: true }, verdict: 'flagged', done: 'updated', failed: 'update_error' },
] as const;

describe('one 429 is waited out', () => {
  it.each(['page', 'list', 'detail'] as const)('recovers on the %s request', async (kind) => {
    forced = { [kind]: 1 };
    const state = await run();

    expect(state).toMatchObject({ phase: 'done', approved: 2 });
    // The page is also read ahead of the walk, and once more after the approvals, which change it.
    expect(count(kind)).toBe(kind === 'page' ? 4 : 2);
    expect(waits(state)).toBe(1);
    expect(errors().total).toBe(0);
  });

  it.each(WRITES)('recovers on the $name', async ({ kind, options, verdict, done }) => {
    judge.verdict = verdict;
    forced = { [kind]: 1 };
    const state = await run(options);

    expect(state.phase).toBe('done');
    expect(count(kind)).toBe(3);
    expect(actions()).toEqual([done, done]);
    expect(waits(state)).toBe(1);
    expect(errors().total).toBe(0);
  });

  it('verifies in the history a save that had been applied despite the 429', async () => {
    judge.verdict = 'flagged';
    forced = { save: 1 };
    saveAnswer = () => 'Identical current translation already exists.';
    history = row(9, 'current', 'Doğrusu').replaceAll('1009', '1001') + row(8, 'current', 'Doğrusu').replaceAll('1008', '1002');
    const state = await run({ autoUpdate: true });

    expect(state).toMatchObject({ phase: 'done', updated: 2 });
    expect(actions()).toEqual(['updated', 'updated']);
  });
});

describe('a second 429 in a row halts the run', () => {
  const HALT = /istek sınırı.*art arda 2 kez/;

  it.each(WRITES)('audits the row once on the $name and touches no other', async ({ kind, options, verdict, failed }) => {
    judge.verdict = verdict;
    forced = { [kind]: 2 };
    const state = await run(options);

    expect(state).toMatchObject({ phase: 'error', running: false });
    expect(state.error).toMatch(HALT);
    expect(count(kind)).toBe(2);
    expect(actions()).toEqual([failed]);
    expect(errors().total).toBe(1);
    expect(errors().entries[0]!.message).toMatch(HALT);
  });

  it.each(['page', 'list', 'detail'] as const)('halts on the %s request with nothing audited', async (kind) => {
    forced = { [kind]: 2 };
    const state = await run();

    expect(state).toMatchObject({ phase: 'error', running: false });
    expect(state.error).toMatch(HALT);
    expect(actions()).toEqual([]);
    expect(errors().total).toBe(1);
    expect(errors().entries[0]!.message).not.toContain('Beklenmeyen');
  });

  it('counts only failures in a row', async () => {
    forced = { list: 1, detail: 1, page: 1, approve: 1 };
    const state = await run();

    expect(state).toMatchObject({ phase: 'done', approved: 2 });
  });

  it('does not drop a rate-limited project from a preview scan', async () => {
    forced = { detail: 1 };
    const targets = await scanQueueTargets({ cookie: 'c', family: 'plugin', cooldownMs: 1 });
    expect(targets).toHaveLength(1);

    forced = { detail: 2 };
    await expect(scanQueueTargets({ cookie: 'c', family: 'plugin', cooldownMs: 1 })).rejects.toThrow(HALT);
  });
});

describe('a stop while a write waits in the gate', () => {
  it.each([
    { verdict: 'exact', options: {}, left: 'left_approvable' },
    { verdict: 'flagged', options: { autoReject: true }, left: 'left_rejectable' },
    { verdict: 'flagged', options: { autoUpdate: true }, left: 'left_rejectable' },
  ] as const)('leaves the row in the queue as not sent ($left)', async ({ verdict, options, left }) => {
    judge.verdict = verdict;
    const update = 'autoUpdate' in options;
    // The cooldown starts just before the write: at the judging, or, for an
    // update, while the history is read ahead of the save.
    if (update) onHistory = () => void limit();
    else judge.before = limit;

    start(options);
    await vi.waitFor(() => expect(queueWorkerManager.getState().rowsProcessed).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    queueWorkerManager.stop();
    await queueWorkerManager.whenIdle();

    expect(count('approve') + count('save')).toBe(0);
    expect(actions()).toEqual([left]);
    expect(listQueueActions(db).rows[0]!.reason).toContain(update ? 'yeni işlem gönderilmedi' : 'istek gönderilmedi');
    const texts = queueWorkerManager.getState().logs.map((l) => l.text).join('\n');
    expect(texts).not.toContain('BELİRSİZ');
  });
});

describe('a stop after a write was answered 429', () => {
  it.each(WRITES)('audits the $name as sent but unconfirmed, not as unsent', async ({ kind, options, verdict, failed }) => {
    judge.verdict = verdict;
    forced = { [kind]: 1 };
    queueWorkerManager.start(db, { mode: 'apply', pauseMs: 0, cooldownMs: 60_000, family: 'plugin', ...options });
    await vi.waitFor(() => expect(waits(queueWorkerManager.getState())).toBe(1));
    queueWorkerManager.stop();
    await queueWorkerManager.whenIdle();

    expect(count(kind)).toBe(1);
    expect(actions()).toEqual([failed.replace('error', 'indeterminate')]);
    const audit = listQueueActions(db).rows[0]!;
    expect(`${audit.reason} ${audit.httpError}`).toContain('429');
    expect(`${audit.reason} ${audit.httpError}`).not.toContain('gönderilmedi');
    const texts = queueWorkerManager.getState().logs.map((l) => l.text).join('\n');
    expect(texts).toContain('İstek gönderildi');
    expect(texts).not.toContain('istek uçuştaydı');
  });
});

describe('the history read that verifies a refused save', () => {
  afterEach(() => vi.useRealTimers());

  const refusedDuringCooldown = async (): Promise<void> => {
    vi.useFakeTimers();
    judge.verdict = 'flagged';
    saveAnswer = () => {
      void limit();
      return 'Identical current translation already exists.';
    };
    history = row(9, 'current', 'Doğrusu').replaceAll('1009', '1001') + row(8, 'current', 'Doğrusu').replaceAll('1008', '1002');
    start({ autoUpdate: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(count('save')).toBe(1);
  };

  it('waits out a cooldown when nobody stops', async () => {
    await refusedDuringCooldown();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(actions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(actions()).toEqual(['updated', 'updated']);
  });

  it('gets five seconds from the stop, gate included, then is audited as unverified', async () => {
    await refusedDuringCooldown();
    queueWorkerManager.stop();
    await vi.advanceTimersByTimeAsync(4_999);
    expect(actions()).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await queueWorkerManager.whenIdle();

    expect(actions()).toEqual(['update_indeterminate']);
    expect(listQueueActions(db).rows[0]!.httpError).toContain('doğrulanamadı');
    expect(listQueueActions(db).rows[0]!.httpError).not.toContain('gönderilmedi');
    expect(count('history')).toBe(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('nonces', () => {
  it.each(WRITES)('are not written to the log ($name, halted or not)', async ({ kind, options, verdict }) => {
    judge.verdict = verdict;
    for (const failures of [0, 2]) {
      forced = { [kind]: failures };
      await run(options);
    }
    const details = listSystemLogs(db, { category: 'queue_worker' }).entries.map((e) => e.details ?? '').join('\n');
    expect(details).toContain('translationId');
    expect(details).not.toMatch(/nonce|"[ars][12]"/i);
  });
});

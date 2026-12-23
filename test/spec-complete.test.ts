import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject } from '../src/project/import.ts';
import { startServer } from '../src/server/http.ts';
import { startTranslation, whenTranslationSettled } from '../src/server/translate.ts';
import { completionWorkerManager, sweepTemporaryProjects, type CompletionState } from '../src/wporg/completionWorker.ts';
import {
  chooseSubProjects,
  parseCompletionList,
  parseSubProjects,
  type SubProjectStat,
} from '../src/wporg/completionScan.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

/** Lets a test make the next PO exports fail the way a rate-limited site does (after fetchExport's own waits). */
const rateLimited = vi.hoisted(() => ({ exports: 0 }));

vi.mock('../src/wporg/fetch.ts', async (original) => {
  const real = await original<typeof import('../src/wporg/fetch.ts')>();
  return {
    ...real,
    fetchExport: (url: string, options?: Parameters<typeof real.fetchExport>[1]) => {
      if (rateLimited.exports > 0) {
        rateLimited.exports -= 1;
        return Promise.reject(new real.RateLimited(url, 4));
      }
      return real.fetchExport(url, options);
    },
  };
});

/**
 * "Proje Tamamlayıcı" against a real server on :memory:, with translate.wordpress.org
 * stubbed (list pages, plugin pages, PO exports, the GlotPress import form) and a
 * stub provider for the model.
 */

const ORIGIN = 'https://translate.wordpress.org';
const realFetch = globalThis.fetch;

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf-8');

// ───────── the stubbed site

type Kind = 'dev' | 'stable' | 'dev-readme' | 'stable-readme';
type Counts = [translated: number, fuzzy: number, untranslated: number, waiting: number];

interface PoUnit {
  id: string;
  str?: string;
  plural?: string;
}

const po = (units: PoUnit[]): string =>
  ['msgid ""', 'msgstr ""', '"Language: tr\\n"', '"Plural-Forms: nplurals=2; plural=(n > 1);\\n"', '']
    .concat(
      units.flatMap((u) =>
        u.plural
          ? [`msgid "${u.id}"`, `msgid_plural "${u.plural}"`, 'msgstr[0] ""', 'msgstr[1] ""', '']
          : [`msgid "${u.id}"`, `msgstr "${u.str ?? ''}"`, ''],
      ),
    )
    .join('\n');

const card = (family: 'plugin' | 'theme', slug: string, percent: number, remaining: number, waiting = 0): string => {
  const seg = family === 'plugin' ? 'wp-plugins' : 'wp-themes';
  return `<div class="project project-${seg} project-${seg}-${slug} percent-${percent}">
    <div class="project-name"><h4><a href="/locale/tr/default/${seg}/${slug}/">Name ${slug}</a></h4></div>
    <div class="project-status">
      <div class="project-status-waiting"><span class="project-status-title">Waiting/Fuzzy</span><span class="project-status-value">${waiting}</span></div>
      <div class="project-status-remaining"><span class="project-status-title">Remaining</span><span class="project-status-value">${remaining.toLocaleString('en')}</span></div>
      <div class="project-status-progress"><span class="project-status-title">Progress</span><span class="project-status-value">${percent}%</span></div>
    </div></div>`;
};

const subTable = (slug: string, subs: Partial<Record<Kind, Counts>>): string =>
  `<table class="gp-table locale-sub-projects"><tbody>${Object.entries(subs)
    .map(
      ([kind, c]) => `<tr><td class="set-name"><strong><a href="/projects/wp-plugins/${slug}/${kind}/tr/default/">${kind}</a></strong>
        <span class="sub-project-status percent-90">99%</span></td>
        <td class="stats translated"><a href="#">${c![0]}</a></td><td class="stats fuzzy"><a href="#">${c![1]}</a></td>
        <td class="stats untranslated"><a href="#">${c![2]}</a></td><td class="stats waiting"><a href="#">${c![3]}</a></td></tr>`,
    )
    .join('')}</table>`;

interface Site {
  /** Cards of each list page, by family; a page past the end is empty. */
  lists: Record<'plugin' | 'theme', string[][]>;
  subs: Record<string, Partial<Record<Kind, Counts>>>;
  /** PO exports by project path (`wp-plugins/alpha/dev`). */
  exports: Record<
    string,
    { all: string; waiting?: string; fuzzy?: string; untranslated?: string; untranslatedStatus?: number; onUntranslated?: () => void }
  >;
  /** Slugs whose import answers without a readable notice. */
  silentImport: Set<string>;
  /** List URLs that answer 429 once. */
  rateLimitOnce: Set<string>;
  /** Called when a GlotPress import form is fetched (before anything is posted). */
  onImportForm?: (() => void) | undefined;
  /** Statuses the next import-form GETs answer with (then 200). */
  importFormStatuses: number[];
  /** Status the import POST answers with instead of success. */
  importPostStatus?: number | undefined;
  /** A list URL that answers with this redirect target. */
  redirectList?: string | undefined;
  /** Pending rows served by the authenticated queue page for a project path. */
  queue?: Record<string, RowSpec[]>;
}

interface RowSpec {
  id: number;
  source: string;
  translation: string;
  status?: string;
}

const queuePage = (rows: RowSpec[]): string =>
  `<script>var gp = {set_status_url: '/projects/example/tr/default/-set-status/'};</script><table>${rows
    .map(
      (row) => `<tr class="preview status-${row.status ?? 'waiting'}" row="${row.id + 1000}-${row.id}">
        <td class="original"><span class="original-text">${row.source}</span></td>
        <td class="translation"><span class="translation-text">${row.translation}</span></td>
        <td><button class="approve" data-nonce="approve-${row.id}"></button></td></tr>`,
    )
    .join('')}</table>`;

let site: Site;
const requests: { url: string; method: string; cookie: string | undefined }[] = [];
const uploads: { projectPath: string; status: string; po: string }[] = [];
/** Requests that went anywhere but translate.wordpress.org or the local server. */
const offOrigin: string[] = [];

const stubSite = (): void => {
  const html = (text: string, status = 200): Promise<Response> => Promise.resolve(new Response(text, { status }));
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://api.wordpress.org/')) return html('{}', 404);
    if (!url.startsWith(ORIGIN)) {
      if (!url.startsWith(base)) offOrigin.push(url);
      return realFetch(input, init);
    }

    const headers = init?.headers as Record<string, string> | undefined;
    const method = init?.method ?? 'GET';
    requests.push({ url, method, cookie: headers?.Cookie });
    const path = new URL(url).pathname;

    const list = /^\/locale\/tr\/default\/(wp-plugins|wp-themes)\/$/.exec(path);
    if (list) {
      if (site.redirectList) {
        return Promise.resolve(new Response(null, { status: 302, headers: { location: site.redirectList } }));
      }
      if (site.rateLimitOnce.delete(url)) return html('slow down', 429);
      const family = list[1] === 'wp-plugins' ? 'plugin' : 'theme';
      const page = Number(new URL(url).searchParams.get('page'));
      return html(`<div id="projects">${(site.lists[family][page - 1] ?? []).join('')}</div>`);
    }
    const plugin = /^\/locale\/tr\/default\/wp-plugins\/([^/]+)\/$/.exec(path);
    if (plugin) return html(subTable(plugin[1]!, site.subs[plugin[1]!] ?? {}));

    const exported = /^\/projects\/(.+)\/tr\/default\/export-translations\/$/.exec(path);
    if (exported) {
      const entry = site.exports[exported[1]!];
      if (!entry) return html('missing', 404);
      const status = new URL(url).searchParams.get('filters[status]');
      if (status === 'untranslated') {
        entry.onUntranslated?.();
        if (entry.untranslatedStatus) return html('boom', entry.untranslatedStatus);
        return html(entry.untranslated ?? entry.all);
      }
      return html(status === 'waiting' ? (entry.waiting ?? po([])) : status === 'fuzzy' ? (entry.fuzzy ?? po([])) : entry.all);
    }

    const queue = /^\/projects\/(.+)\/tr\/default\/$/.exec(path);
    if (queue) {
      if (method === 'POST') {
        const body = new URLSearchParams(String(init?.body));
        return html(`<tr class="preview status-current" row="1-${body.get('translation_id')}"></tr>`);
      }
      return html(queuePage(site.queue?.[queue[1]!] ?? []));
    }
    if (/^\/projects\/.+\/tr\/default\/-set-status\/$/.test(path) && method === 'POST') {
      const body = new URLSearchParams(String(init?.body));
      return html(`<tr class="preview status-current" row="1-${body.get('translation_id')}"></tr>`);
    }

    const imported = /^\/projects\/(.+)\/tr\/default\/import-translations\/$/.exec(path);
    if (imported) {
      const projectPath = imported[1]!;
      if (method === 'GET') {
        site.onImportForm?.();
        const forced = site.importFormStatuses.shift();
        if (forced) return html('nope', forced);
        return html('<form><input type="hidden" name="_gp_route_nonce" value="nonce1"></form>');
      }
      const form = init!.body as FormData;
      uploads.push({
        projectPath,
        status: String(form.get('status')),
        po: await (form.get('import-file') as Blob).text(),
      });
      const slug = projectPath.split('/')[1]!;
      if (site.importPostStatus) return html('nope', site.importPostStatus);
      return html(site.silentImport.has(slug) ? '<html></html>' : '<div class="notice-success">Imported</div>');
    }
    return html('unexpected', 500);
  });
};

// ───────── the model

const answered: string[] = [];
/** Names of the tags a project carried while the model was asked about it. */
const tagsSeen = new Set<string>();
let db: Db;

const provider = (): TranslationProvider => ({
  name: 'stub',
  translate(request: TranslationRequest) {
    const tags = db.prepare(`SELECT DISTINCT t.name FROM project_tags pt JOIN tags t ON t.id = pt.tag_id`).all() as {
      name: string;
    }[];
    for (const row of tags) tagsSeen.add(row.name);
    return Promise.resolve(
      request.items.map((item) => {
        answered.push(item.s);
        // A translation that loses the placeholder is refused by a blocking check.
        const t = item.s.includes('BLOCK') ? 'bozuk' : `TR ${item.s}`;
        return { i: item.i, t, ...(item.p !== undefined ? { tp: `TR ${item.p}` } : {}) };
      }),
    );
  },
});

const failing = (): TranslationProvider => ({
  name: 'stub',
  translate: () => Promise.reject(new Error('model unreachable')),
});

/** A model that never answers until stopped; `inFlight` resolves once it has been asked. */
const blocking = (): { provider: TranslationProvider; inFlight: Promise<void> } => {
  let asked: () => void = () => undefined;
  const inFlight = new Promise<void>((resolve) => {
    asked = resolve;
  });
  return {
    inFlight,
    provider: {
      name: 'blocking',
      translate: (_request, signal) =>
        new Promise((_resolve, reject) => {
          asked();
          signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
        }),
    },
  };
};

// ───────── harness

let server: ReturnType<typeof startServer>;
let base: string;

const post = (path: string, body: unknown) =>
  realFetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

interface Listed {
  projectPath: string;
  name: string;
  percent: number;
  remaining: number;
  waiting: number;
  selectable: boolean;
  reason?: string;
  url: string;
}

let lastScan: Listed[] = [];
/** The projects a user would tick: every selectable one of the last list. */
const targetsOf = (): string[] => lastScan.filter((p) => p.selectable).map((p) => p.projectPath);

const scan = async (family: string, extra: Record<string, unknown> = {}) => {
  const res = await post('/api/completion/scan', { family, pauseMs: 0, backoffMs: 1, ...extra });
  const body = (await res.json()) as { projects: Listed[]; error?: string };
  lastScan = body.projects ?? [];
  return { status: res.status, body };
};

const run = async (config: Record<string, unknown> = {}, model: TranslationProvider = provider()): Promise<CompletionState> => {
  completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, cooldownMs: 1, targets: targetsOf(), ...config }, model);
  await completionWorkerManager.whenIdle();
  return completionWorkerManager.getState();
};

const projectCount = (): number => (db.prepare(`SELECT COUNT(*) AS n FROM projects`).get() as { n: number }).n;
const logs = (category: string) =>
  db.prepare(`SELECT level, message FROM system_logs WHERE category = ? ORDER BY id`).all(category) as {
    level: string;
    message: string;
  }[];

/** One plugin with a dev and a dev-readme sub-project, ready to be completed. */
const alpha = (): void => {
  site.lists.plugin = [[card('plugin', 'alpha', 99, 5)]];
  site.subs.alpha = {
    dev: [10, 0, 4, 0],
    'dev-readme': [3, 0, 1, 0],
    stable: [10, 0, 0, 0],
    'stable-readme': [3, 0, 0, 0],
  };
  site.exports['wp-plugins/alpha/dev'] = {
    all: po([
      { id: 'Save', str: 'Kaydet' },
      { id: 'Cancel' },
      { id: 'Close' },
      { id: 'Hello %s BLOCK' },
      { id: 'One file', plural: '%d files' },
    ]),
  };
  site.exports['wp-plugins/alpha/dev-readme'] = { all: po([{ id: 'Readme line' }]) };
};

const tagId = (name: string): number => (db.prepare(`SELECT id FROM tags WHERE name = ?`).get(name) as { id: number }).id;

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
  db.exec(`DELETE FROM projects; DELETE FROM glossary_entries; DELETE FROM ai_memory; DELETE FROM system_logs;`);
  for (const name of ['plugin', 'theme']) db.prepare(`INSERT OR IGNORE INTO tags (name) VALUES (?)`).run(name);
  site = { lists: { plugin: [], theme: [] }, subs: {}, exports: {}, silentImport: new Set(), rateLimitOnce: new Set(), importFormStatuses: [] };
  rateLimited.exports = 0;
  completionWorkerManager.setScan([]);
  lastScan = [];
  requests.length = 0;
  offOrigin.length = 0;
  uploads.length = 0;
  answered.length = 0;
  tagsSeen.clear();
  stubSite();
});

afterEach(async () => {
  completionWorkerManager.stop();
  await completionWorkerManager.whenIdle();
  await whenTranslationSettled();
  vi.unstubAllGlobals();
});

// ───────── parsers

describe('parsers against the recorded pages', () => {
  it('reads the cards of a list page: percent, remaining, waiting', () => {
    const cards = parseCompletionList(fixture('wporg-completion-list.html'), 'plugin');

    expect(cards.map((c) => [c.slug, c.percent, c.remaining, c.waiting])).toEqual([
      ['wordpress-seo', 100, 0, 0],
      ['learning-management-system', 99, 10, 0],
      ['bbpress', 99, 2, 0],
      ['mammoth-forms', 99, 2, 0],
    ]);
    expect(cards[1]!.name).toContain('Masteriyo LMS');
  });

  it('skips a card whose link leaves translate.wordpress.org', () => {
    const skipped: string[] = [];
    const html = fixture('wporg-completion-list.html').replaceAll(
      'href="/locale/tr/default/wp-plugins/bbpress/"',
      'href="https://evil.example/locale/tr/default/wp-plugins/bbpress/"',
    );
    const cards = parseCompletionList(html, 'plugin', (what) => skipped.push(what));

    expect(cards.map((c) => c.slug)).not.toContain('bbpress');
    expect(skipped).toHaveLength(1);
  });

  it('reads the sub-project rows with their own counts, thousands separators included', () => {
    const subs = parseSubProjects(fixture('wporg-completion-plugin.html'), 'learning-management-system');

    expect(subs.map((s) => [s.kind, s.translated, s.untranslated])).toEqual([
      ['stable', 8289, 1],
      ['stable-readme', 169, 4],
      ['dev', 8289, expect.any(Number)],
      ['dev-readme', expect.any(Number), expect.any(Number)],
    ]);
    // Another plugin's rows are not read.
    expect(parseSubProjects(fixture('wporg-completion-plugin.html'), 'other')).toEqual([]);
  });

  const stat = (kind: SubProjectStat['kind']): SubProjectStat => ({ kind, translated: 1, fuzzy: 0, untranslated: 1, waiting: 0 });

  it('chooses development before stable for both code and readme', () => {
    const kinds = (list: SubProjectStat[]) => chooseSubProjects(list).map((s) => s.kind);

    expect(kinds([stat('stable'), stat('stable-readme'), stat('dev'), stat('dev-readme')])).toEqual(['dev', 'stable', 'dev-readme', 'stable-readme']);
    expect(kinds([stat('stable'), stat('stable-readme')])).toEqual(['stable', 'stable-readme']);
    expect(kinds([stat('stable'), stat('dev'), stat('stable-readme')])).toEqual(['dev', 'stable', 'stable-readme']);
    expect(kinds([stat('dev')])).toEqual(['dev']);
    expect(kinds([])).toEqual([]);
  });
});

// ───────── the list

describe('fetching the list', () => {
  it('lists 99% projects closest first, leaves 100% out and keeps cards with waiting submissions selectable', async () => {
    site.lists.plugin = [
      [
        card('plugin', 'full', 100, 0),
        card('plugin', 'near', 99, 2),
        card('plugin', 'pending', 98, 7, 3),
        card('plugin', 'half', 50, 400),
      ],
    ];
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => [p.projectPath, p.selectable, p.reason])).toEqual([
      ['wp-plugins/near', true, undefined],
      ['wp-plugins/pending', true, undefined],
      ['wp-plugins/half', true, undefined],
    ]);
    expect(body.projects[0]).toMatchObject({ percent: 99, remaining: 2, url: `${ORIGIN}/locale/tr/default/wp-plugins/near/` });
  });

  it('keeps scanning pages and includes a project when waiting/fuzzy work lifts it to 50%', async () => {
    site.lists.plugin = [
      [card('plugin', 'a', 90, 5), card('plugin', 'b', 49, 500), card('plugin', 'c', 70, 9)],
      [card('plugin', 'd', 40, 9)],
    ];
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/a', 'wp-plugins/c']);
    expect(requests.filter((r) => r.url.includes('/wp-plugins/?'))).toHaveLength(3);

    site.lists.plugin = [[card('plugin', 'pending-half', 49, 500, 500)]];
    const lifted = await scan('plugin');
    expect(lifted.body.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/pending-half']);
  });

  it('reads five list pages at most', async () => {
    site.lists.plugin = Array.from({ length: 8 }, (_, page) => [card('plugin', `p${page + 1}`, 99 - page, 3)]);
    const { body } = await scan('plugin');

    expect(requests.filter((r) => r.url.includes('/wp-plugins/?'))).toHaveLength(5);
    expect(body.projects.map((p) => p.projectPath)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'].map((s) => `wp-plugins/${s}`));
  });

  it('merges plugins and themes for "all", sorted by percent', async () => {
    site.lists.plugin = [[card('plugin', 'pa', 97, 9)]];
    site.lists.theme = [[card('theme', 'tb', 99, 1)]];
    const { body } = await scan('all');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-themes/tb', 'wp-plugins/pa']);
  });

  it('reads the recorded page: ties by fewest remaining first', async () => {
    site.lists.plugin = [[]];
    const html = fixture('wporg-completion-list.html');
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(ORIGIN)) {
        requests.push({ url, method: 'GET', cookie: undefined });
        return Promise.resolve(new Response(url.includes('page=1') ? html : '<div></div>'));
      }
      return realFetch(input, init);
    });
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => p.projectPath)).toEqual([
      'wp-plugins/bbpress',
      'wp-plugins/mammoth-forms',
      'wp-plugins/learning-management-system',
    ]);
  });

  it('refuses an unknown family, waits out a 429 and sends no cookie and nothing off-origin', async () => {
    expect((await scan('patterns')).status).toBe(400);

    site.lists.plugin = [[card('plugin', 'a', 90, 5)]];
    site.rateLimitOnce.add(`${ORIGIN}/locale/tr/default/wp-plugins/?s=&page=1&filter=percent-completed`);
    const { body } = await scan('plugin');

    expect(body.projects).toHaveLength(1);
    expect(requests.length).toBeGreaterThan(1);
    for (const request of requests) {
      expect(new URL(request.url).origin).toBe(ORIGIN);
      expect(request.cookie).toBeUndefined();
    }
  });
});

// ───────── a run

describe('starting', () => {
  it('needs a list first', async () => {
    const res = await post('/api/completion/start', {});
    expect(res.status).toBe(400);
  });

  it('refuses unknown targets but accepts a pending target for evaluation', async () => {
    site.lists.plugin = [[card('plugin', 'ok', 90, 5), card('plugin', 'pending', 90, 5, 2)]];
    await scan('plugin');

    expect((await post('/api/completion/start', { targets: ['wp-plugins/never-listed'] })).status).toBe(400);
    const pending = await post('/api/completion/start', { targets: ['wp-plugins/pending'] });
    expect(pending.status).toBe(200);
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();
    expect((await post('/api/completion/start', { targets: ['patterns/core'] })).status).toBe(400);
    expect((await post('/api/completion/start', { targets: ['wp-plugins/ok'], pauseMs: -1 })).status).toBe(400);
  });

  it('refuses to start when the tag of the family does not exist, and creates none', async () => {
    alpha();
    await scan('plugin');
    db.prepare(`DELETE FROM tags WHERE name = 'plugin'`).run();

    const res = await post('/api/completion/start', { engine: 'claude', pauseMs: 0, targets: targetsOf() });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('"plugin"');
    expect(db.prepare(`SELECT COUNT(*) AS n FROM tags WHERE name = 'plugin'`).get()).toEqual({ n: 0 });
    expect(requests.filter((r) => r.url.includes('/projects/'))).toHaveLength(0);
  });

  it('refuses to start while a translation run is going', async () => {
    alpha();
    await scan('plugin');
    const id = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/other', translateUrl: 'https://x/other/' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Open' } as TranslationUnit] } satisfies Catalogue,
    );
    let release: () => void = () => undefined;
    const slow: TranslationProvider = {
      name: 'slow',
      translate: (request) =>
        new Promise((resolve) => {
          release = () => resolve(request.items.map((item) => ({ i: item.i, t: 'Aç' })));
        }),
    };
    startTranslation(db, id, { provider: slow, lanes: 1 });

    const res = await post('/api/completion/start', { engine: 'claude', pauseMs: 0, targets: targetsOf() });
    expect(res.status).toBe(409);

    release();
    await whenTranslationSettled();
  });
});

describe('completing a plugin', () => {
  it('sends only what was untranslated, as current, in order Sözlük then model, and deletes the local projects', async () => {
    alpha();
    // Sözlük fills "Close"; "Save" is already translated upstream.
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Close', 'verb', ?, 'Kapat', 'owner')`,
    ).run(sourceHash('Close'), tagId('plugin'));
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', running: false, projectsTotal: 1, projectsCompleted: 1, failedProjects: 0 });
    // Stable sub-projects have no untranslated strings.
    expect(uploads.map((u) => [u.projectPath, u.status])).toEqual([
      ['wp-plugins/alpha/dev', 'current'],
      ['wp-plugins/alpha/dev-readme', 'current'],
    ]);
    expect(requests.some((r) => r.url.includes('/stable'))).toBe(false);

    const dev = uploads[0]!.po;
    expect(dev).toContain('Kapat');
    expect(dev).toContain('TR Cancel');
    expect(dev).toContain('TR One file');
    expect(dev).toContain('TR %d files');
    expect(dev).not.toContain('Kaydet'); // already translated upstream: not in the snapshot
    expect(dev).not.toContain('bozuk'); // blocked: left empty, not sent
    expect(uploads[1]!.po).toContain('TR Readme line');

    // Close, Cancel, One file, Readme line.
    expect(state.sent).toBe(4);
    expect(state.leftEmpty).toBe(1);
    // The blocked string's reason and refused text outlive the temporary project.
    expect(state.logs.filter((l) => l.level === 'warn' && l.text.includes('[printf-placeholders]') && l.text.includes('→ "bozuk"'))).toHaveLength(1);
    const refused = db
      .prepare(`SELECT details FROM system_logs WHERE category = 'completion' AND level = 'warn' AND message LIKE '%kalite kontrolüne takıldı%'`)
      .all() as { details: string }[];
    expect(refused).toHaveLength(1);
    expect(JSON.parse(refused[0]!.details)).toMatchObject({ translation: 'bozuk', failures: [{ rule: 'printf-placeholders' }] });
    expect(answered).not.toContain('Close');
    expect(answered).not.toContain('Save');

    expect(projectCount()).toBe(0);
    expect(tagsSeen).toEqual(new Set(['plugin']));
    expect((db.prepare(`SELECT COUNT(*) AS n FROM ai_memory`).get() as { n: number }).n).toBeGreaterThan(0);
    expect(logs('completion').length).toBeGreaterThan(0);
  });

  it('translates stable strings still open after the matching development project is sent', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 4)]];
    site.subs.alpha = { dev: [1, 0, 1, 0], stable: [1, 0, 2, 0], 'dev-readme': [1, 0, 1, 0], 'stable-readme': [1, 0, 2, 0] };
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Shared code' }]) };
    site.exports['wp-plugins/alpha/stable'] = { all: po([{ id: 'Shared code' }, { id: 'Stable code' }]), untranslated: po([{ id: 'Stable code' }]) };
    site.exports['wp-plugins/alpha/dev-readme'] = { all: po([{ id: 'Shared readme' }]) };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Shared readme' }, { id: 'Stable readme' }]), untranslated: po([{ id: 'Stable readme' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev', 'wp-plugins/alpha/stable', 'wp-plugins/alpha/dev-readme', 'wp-plugins/alpha/stable-readme']);
    expect(uploads[1]!.po).toContain('Stable code');
    expect(uploads[1]!.po).not.toContain('Shared code');
    expect(uploads[3]!.po).toContain('Stable readme');
    expect(uploads[3]!.po).not.toContain('Shared readme');
    expect(answered).toEqual(['Shared code', 'Stable code', 'Shared readme', 'Stable readme']);
    expect(state).toMatchObject({ sent: 4, failedProjects: 0 });
    expect(projectCount()).toBe(0);
  });

  it('processes a lone untranslated stable readme string when development is complete', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1)]];
    site.subs.alpha = { dev: [10, 0, 0, 0], stable: [10, 0, 0, 0], 'dev-readme': [10, 0, 0, 0], 'stable-readme': [9, 0, 1, 0] };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Stable only' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/stable-readme']);
    expect(uploads[0]!.po).toContain('TR Stable only');
    expect(state).toMatchObject({ sent: 1, failedProjects: 0 });
    expect(projectCount()).toBe(0);
  });

  it('finds the untranslated strings from the exports when the sub-project table prints all zeros', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1)]];
    site.subs.alpha = { dev: [10, 0, 0, 0], stable: [10, 0, 0, 0], 'dev-readme': [0, 0, 0, 0], 'stable-readme': [10, 0, 0, 0] };
    for (const kind of ['dev', 'stable', 'stable-readme']) {
      site.exports[`wp-plugins/alpha/${kind}`] = { all: po([]), untranslated: po([]) };
    }
    site.exports['wp-plugins/alpha/dev-readme'] = {
      all: po([{ id: 'Hidden readme line' }]),
      untranslated: po([{ id: 'Hidden readme line' }]),
    };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev-readme']);
    expect(uploads[0]!.po).toContain('TR Hidden readme line');
    expect(state).toMatchObject({ sent: 1, failedProjects: 0, skippedProjects: 0 });
    expect(projectCount()).toBe(0);
    expect(logs('completion').some((l) => l.level === 'warn' && l.message.includes('alt proje tablosu'))).toBe(true);
  });

  it('skips a project whose exports confirm there is nothing untranslated', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1)]];
    site.subs.alpha = { dev: [10, 0, 0, 0], stable: [10, 0, 0, 0] };
    site.exports['wp-plugins/alpha/dev'] = { all: po([]), untranslated: po([]) };
    site.exports['wp-plugins/alpha/stable'] = { all: po([]), untranslated: po([]) };
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ skippedProjects: 1, sent: 0, failedProjects: 0 });
    expect(uploads).toEqual([]);
    expect(requests.some((r) => r.url.includes('import-translations'))).toBe(false);
    expect(projectCount()).toBe(0);
  });

  it('does not overwrite an owner edit made while stable is being refreshed', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 2)]];
    site.subs.alpha = { dev: [1, 0, 1, 0], stable: [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Dev' }]) };
    site.exports['wp-plugins/alpha/stable'] = {
      all: po([{ id: 'Stable' }]),
      onUntranslated: () => {
        // The import fetches the untranslated export too; act on the later refresh only.
        if ((db.prepare(`SELECT COUNT(*) AS n FROM translation_units WHERE msgid = 'Stable'`).get() as { n: number }).n === 0) return;
        db.prepare(`UPDATE translation_units SET state = 'review', msgstr = 'Elle yazıldı' WHERE msgid = 'Stable'`).run();
      },
    };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev']);
    expect(answered).toEqual(['Dev']);
    expect(state).toMatchObject({ sent: 1, failedProjects: 0 });
  });

  it('stops before translating stable when stopped during its refresh', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 2)]];
    site.subs.alpha = { dev: [1, 0, 1, 0], stable: [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Dev' }]) };
    site.exports['wp-plugins/alpha/stable'] = {
      all: po([{ id: 'Stable' }]),
      onUntranslated: () => {
        // The import fetches the untranslated export too; only a stop during the later refresh counts.
        if ((db.prepare(`SELECT COUNT(*) AS n FROM translation_units WHERE msgid = 'Stable'`).get() as { n: number }).n === 0) return;
        completionWorkerManager.stop();
      },
    };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev']);
    expect(answered).toEqual(['Dev']);
    expect(state).toMatchObject({ phase: 'stopped', sent: 1 });
    expect(projectCount()).toBe(0);
  });

  it('falls back to stable and stable-readme when there is no dev, and skips sub-projects with nothing untranslated', async () => {
    site.lists.plugin = [[card('plugin', 'beta', 99, 1)]];
    site.subs.beta = { stable: [10, 0, 2, 0], 'stable-readme': [3, 0, 0, 0] };
    site.exports['wp-plugins/beta/stable'] = { all: po([{ id: 'One' }, { id: 'Two' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/beta/stable']);
    expect(state.sent).toBe(2);
    expect(requests.some((r) => r.url.includes('stable-readme/tr'))).toBe(false);
  });

  it('evaluates a waiting submission with AI and deletes what it imported', async () => {
    alpha();
    // The card was stale: the export shows a waiting submission.
    site.exports['wp-plugins/alpha/dev-readme'] = { all: po([{ id: 'Readme line' }]), waiting: po([{ id: 'Readme line', str: 'Satır' }]) };
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', projectsCompleted: 1, sent: 4 });
    expect(uploads.map((upload) => upload.projectPath)).toEqual(['wp-plugins/alpha/dev', 'wp-plugins/alpha/dev-readme']);
    expect(answered).toContain('Readme line');
    expect(projectCount()).toBe(0);
  });

  it('keeps an exact local pending wording unchanged and does not ask AI', async () => {
    alpha();
    site.exports['wp-plugins/alpha/dev-readme'] = {
      all: po([{ id: 'Readme line' }]),
      waiting: po([{ id: 'Readme line', str: 'Satır' }]),
    };
    site.queue = { 'wp-plugins/alpha/dev-readme': [{ id: 77, source: 'Readme line', translation: 'Satır' }] };
    db.prepare(
      `INSERT INTO glossary_entries (source_hash, source_text, pos, tag_id, translation, origin)
       VALUES (?, 'Readme line', 'noun', ?, 'satır', 'owner')`,
    ).run(sourceHash('Readme line'), tagId('plugin'));
    await scan('plugin');

    const state = await run();

    expect(state.sent).toBe(4);
    expect(answered).not.toContain('Readme line');
    expect(uploads.find((upload) => upload.projectPath.endsWith('dev-readme'))).toBeUndefined();
    expect(requests.some((request) => request.method === 'POST' && request.url.includes('-set-status/'))).toBe(true);
  });

  it('approves a pending model match without uploading its proposal', async () => {
    alpha();
    const path = 'wp-plugins/alpha/dev-readme';
    const submission = { id: 'Readme line', str: 'tr Readme line' };
    site.exports[path] = { all: po([{ id: submission.id }]), waiting: po([submission]) };
    site.queue = { [path]: [{ id: 77, source: submission.id, translation: submission.str }] };
    await scan('plugin');

    const state = await run();

    expect(state.sent).toBe(4);
    expect(answered).toContain(submission.id);
    expect(uploads.some((upload) => upload.projectPath === path)).toBe(false);
    expect(requests.some((request) => request.method === 'POST' && request.url.includes('-set-status/'))).toBe(true);
  });

  it('never deletes or touches a project that was already imported locally', async () => {
    alpha();
    await scan('plugin');
    const mine = importProject(
      db,
      {
        family: 'plugin',
        projectPath: 'wp-plugins/alpha/dev',
        subProject: 'dev',
        translateUrl: `${ORIGIN}/projects/wp-plugins/alpha/dev/tr/default/`,
        name: 'Mine',
      },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Mine only' } as TranslationUnit] },
    );

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', skippedProjects: 1, sent: 0 });
    expect(projectCount()).toBe(1);
    expect((db.prepare(`SELECT id FROM projects`).get() as { id: number }).id).toBe(mine);
    expect(uploads).toEqual([]);
    expect(answered).toEqual([]);
    expect(requests.some((r) => r.url.includes('export-translations'))).toBe(false);
    expect(logs('completion').some((l) => l.level === 'warn' && l.message.includes('zaten eklenmiş'))).toBe(true);
  });

  it('stops the whole run when the model fails, sends nothing from that sub-project and starts no later project', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    await scan('plugin');

    const state = await run({}, failing());

    expect(state).toMatchObject({ phase: 'error', running: false, sent: 0 });
    expect(state.error).toContain('model unreachable');
    expect(uploads).toEqual([]);
    expect(projectCount()).toBe(0);
    expect(requests.some((r) => r.url.includes('wp-plugins/beta'))).toBe(false);
    expect(logs('completion').filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('counts a project whose result cannot be read as failed, and goes on with the next one', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    site.silentImport.add('alpha');
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', failedProjects: 1, projectsCompleted: 2 });
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev', 'wp-plugins/beta/dev']);
    expect(state.sent).toBe(1);
    const failure = logs('completion').find((l) => l.level === 'error');
    expect(failure?.message).toContain('translate.wordpress.org');
    expect(projectCount()).toBe(0);
  });

  it('on stop sends nothing and still deletes the local projects', async () => {
    alpha();
    await scan('plugin');
    const model = blocking();
    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, model.provider);
    await model.inFlight;
    expect(completionWorkerManager.stop()).toMatchObject({ running: true, phase: 'stopping' });
    await completionWorkerManager.whenIdle();

    expect(completionWorkerManager.getState().phase).toBe('stopped');
    expect(uploads).toEqual([]);
    expect(projectCount()).toBe(0);
  });
});

describe('completing a theme', () => {
  it('is a single project with the theme tag, and every request stays on translate.wordpress.org', async () => {
    site.lists.theme = [[card('theme', 'gamma', 98, 2)]];
    site.exports['wp-themes/gamma'] = { all: po([{ id: 'Menu' }, { id: 'Footer' }, { id: 'Done', str: 'Bitti' }]) };
    await scan('theme');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', sent: 2 });
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-themes/gamma']);
    expect(tagsSeen).toEqual(new Set(['theme']));
    expect(projectCount()).toBe(0);
    for (const request of requests) expect(new URL(request.url).origin).toBe(ORIGIN);
    // The session cookie goes to the import form only, never to a list or plugin page.
    for (const request of requests.filter((r) => r.url.includes('/locale/'))) expect(request.cookie).toBeUndefined();
  });

  it('runs only the ticked projects', async () => {
    site.lists.theme = [[card('theme', 'gamma', 98, 2), card('theme', 'delta', 97, 1)]];
    site.exports['wp-themes/gamma'] = { all: po([{ id: 'Menu' }]) };
    site.exports['wp-themes/delta'] = { all: po([{ id: 'Footer' }]) };
    await scan('theme');

    await run({ targets: ['wp-themes/delta'] });

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-themes/delta']);
    expect(requests.some((r) => r.url.includes('wp-themes/gamma'))).toBe(false);
  });
});

describe('app status', () => {
  it('reports a completion run as busy while it works', async () => {
    alpha();
    await scan('plugin');
    const model = blocking();
    const status = async () => (await (await realFetch(`${base}/api/app-status`)).json()) as { busy: boolean; completionRunning: boolean };
    expect(await status()).toMatchObject({ completionRunning: false });

    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, model.provider);
    expect(await status()).toMatchObject({ busy: true, completionRunning: true });

    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();
  });
});

describe('request checks', () => {
  it('refuses unknown keys, a missing targets list and an engine that is not enabled', async () => {
    alpha();
    await scan('plugin');
    const targets = targetsOf();

    expect((await post('/api/completion/start', { targets, engine: 'claude', mode: 'apply' })).status).toBe(400);
    expect((await post('/api/completion/start', { engine: 'claude' })).status).toBe(400);
    expect((await post('/api/completion/start', { targets, engine: 'not-a-tool' })).status).toBe(400);
    db.prepare(`UPDATE ai_agents SET enabled = 0 WHERE id = 'codex'`).run();
    expect((await post('/api/completion/start', { targets, engine: 'codex' })).status).toBe(400);
    expect(requests.filter((r) => r.url.includes('/projects/'))).toHaveLength(0);
  });

  it('accepts a card with waiting submissions as a target', async () => {
    site.lists.theme = [[card('theme', 'busy', 98, 4, 2)]];
    await scan('theme');

    const res = await post('/api/completion/start', { targets: ['wp-themes/busy'], engine: 'claude' });

    expect(res.status).toBe(200);
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();
  });

  it('does not follow a redirect off translate.wordpress.org', async () => {
    site.redirectList = 'https://evil.example/locale/tr/default/wp-plugins/';
    const { status, body } = await scan('plugin');

    expect(status).toBe(400);
    expect(body.error).toContain('Yönlendirme');
    expect(offOrigin).toEqual([]);
  });
});

describe('what is sent', () => {
  it('never sends a unit the run did not own: an edited one, a waiting suggestion, a plural without its plural form', async () => {
    alpha();
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'Save', str: 'Kaydet' }, { id: 'Done', str: 'Bitti' }, { id: 'Cancel' }, { id: 'One file', plural: '%d files' }]),
    };
    await scan('plugin');
    const model: TranslationProvider = {
      name: 'meddling',
      translate(request) {
        // While the model works the owner edits one unit and a suggestion lands on another.
        db.prepare(`UPDATE translation_units SET msgstr = 'Elle yazıldı', state = 'review' WHERE msgid = 'Save'`).run();
        db.prepare(`UPDATE translation_units SET state = 'review', suggestion = 'waiting' WHERE msgid = 'Done'`).run();
        return Promise.resolve(
          request.items.map((item) => ({ i: item.i, t: `TR ${item.s}` })), // a plural answer without `tp`
        );
      },
    };

    const state = await run({}, model);

    const dev = uploads.find((u) => u.projectPath === 'wp-plugins/alpha/dev')!.po;
    expect(dev).toContain('TR Cancel');
    expect(dev).not.toContain('Elle yazıldı');
    expect(dev).not.toContain('Bitti');
    expect(dev).not.toContain('One file');
    expect(state.sent).toBe(2); // Cancel and the readme line
    expect(state.leftEmpty).toBe(1); // the plural
  });

  it('processes a plugin whose plugin page shows a waiting submission', async () => {
    alpha();
    site.subs.alpha = { ...site.subs.alpha, dev: [10, 0, 4, 2] };
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', skippedProjects: 0, sent: 4 });
    expect(requests.some((r) => r.url.includes('export-translations'))).toBe(true);
  });

  it('drops a unit somebody translated meanwhile, and says so', async () => {
    alpha();
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'Cancel' }, { id: 'Close' }]),
      untranslated: po([{ id: 'Close' }]),
    };
    await scan('plugin');

    const state = await run();

    const dev = uploads.find((u) => u.projectPath === 'wp-plugins/alpha/dev')!.po;
    expect(dev).toContain('TR Close');
    expect(dev).not.toContain('Cancel');
    expect(state).toMatchObject({ droppedUpstream: 1, sent: 2 }); // Close and the readme line
    expect(logs('completion').some((l) => l.message.includes('bu arada çevrilmiş, gönderilmedi'))).toBe(true);
  });

  it('sends nothing for a sub-project whose current state cannot be read, and goes on', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    site.exports['wp-plugins/alpha/dev'] = { ...site.exports['wp-plugins/alpha/dev']!, untranslatedStatus: 500 };
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', failedProjects: 1, projectsCompleted: 2 });
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/beta/dev']);
    expect(projectCount()).toBe(0);
  });
});

describe('stopping', () => {
  it('stays running until it has unwound and sends no POST when stopped before it', async () => {
    alpha();
    await scan('plugin');
    // The stop arrives while the import form is being fetched, just before the POST.
    site.onImportForm = () => {
      completionWorkerManager.stop();
    };

    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, provider());
    await completionWorkerManager.whenIdle();

    expect(uploads).toEqual([]);
    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'stopped', running: false, sent: 0 });
    expect(projectCount()).toBe(0);
    expect(logs('completion').some((l) => l.message.includes('içe aktarma isteği gönderilmedi'))).toBe(true);
  });

  it('refuses the review screen\'s translate route while a completion run is active', async () => {
    alpha();
    await scan('plugin');
    const model = blocking();
    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, model.provider);
    await model.inFlight;

    const res = await post('/api/projects/1/translate', {});

    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('Proje Tamamlayıcı');
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();
  });
});

describe('leftover temporary projects', () => {
  it('sweeps only projects with the recorded ownership token', async () => {
    const make = (name: string, url: string): number =>
      importProject(
        db,
        { family: 'plugin', projectPath: `wp-plugins/${name}/dev`, subProject: 'dev', translateUrl: url },
        { headers: {}, units: [{ ordinal: 0, msgid: name } as TranslationUnit] },
      );
    const leftover = make('left', `${ORIGIN}/projects/wp-plugins/left/dev/tr/default/`);
    const reused = make('reused', `${ORIGIN}/projects/wp-plugins/reused/dev/tr/default/`);
    const owners = make('owners', `${ORIGIN}/projects/wp-plugins/owners/dev/tr/default/`);
    const addOwner = db.prepare(`INSERT INTO completion_project_owners (project_id, token) VALUES (?, ?)`);
    addOwner.run(leftover, 'left-token');
    addOwner.run(reused, 'reused-token');
    setAppSetting(
      db,
      'completion_temp_projects',
      JSON.stringify([
        { id: leftover, translateUrl: `${ORIGIN}/projects/wp-plugins/left/dev/tr/default/`, token: 'left-token' },
        // The recorded address no longer matches: the rowid now belongs to somebody else's project.
        { id: reused, translateUrl: `${ORIGIN}/projects/wp-plugins/gone/dev/tr/default/`, token: 'reused-token' },
        // Same id and address, but another import of it: the owner's project, not this run's.
        { id: owners, translateUrl: `${ORIGIN}/projects/wp-plugins/owners/dev/tr/default/`, token: 'an-older-import' },
      ]),
    );

    expect(sweepTemporaryProjects(db)).toBe(1);

    const ids = (db.prepare(`SELECT id FROM projects ORDER BY id`).all() as { id: number }[]).map((r) => r.id);
    expect(ids).toEqual([reused, owners]);
    expect(logs('completion').filter((l) => l.level === 'warn')).toHaveLength(1);
    expect(sweepTemporaryProjects(db)).toBe(0);
  });

  it('preserves a same-address replacement with a reused id and legacy records without a token', () => {
    const url = `${ORIGIN}/projects/wp-plugins/left/dev/tr/default/`;
    const input = { family: 'plugin' as const, projectPath: 'wp-plugins/left/dev', subProject: 'dev', translateUrl: url };
    const catalogue = { headers: {}, units: [{ ordinal: 0, msgid: 'left' } as TranslationUnit] };
    const temporary = importProject(db, input, catalogue);
    db.prepare(`INSERT INTO completion_project_owners (project_id, token) VALUES (?, ?)`).run(temporary, 'old-token');
    setAppSetting(db, 'completion_temp_projects', JSON.stringify([{ id: temporary, translateUrl: url, token: 'old-token' }]));
    db.prepare(`DELETE FROM projects WHERE id = ?`).run(temporary);
    const replacement = importProject(db, input, catalogue);
    expect(replacement).toBe(temporary);
    expect(sweepTemporaryProjects(db)).toBe(0);
    expect(projectCount()).toBe(1);
    setAppSetting(db, 'completion_temp_projects', JSON.stringify([{ id: replacement, translateUrl: url, fingerprint: 'old' }]));
    expect(sweepTemporaryProjects(db)).toBe(0);
    expect(projectCount()).toBe(1);
  });

  it('preserves a replacement when the project changes during the upstream recheck', async () => {
    alpha();
    site.subs.alpha = { dev: [1, 0, 1, 0] };
    let replacementId = 0;
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'Cancel' }]),
      onUntranslated: () => {
        // Skip the import's own untranslated fetch; replace the project on the later recheck.
        if ((db.prepare(`SELECT COUNT(*) AS n FROM translation_units`).get() as { n: number }).n === 0) return;
        const row = db.prepare(`SELECT id FROM projects`).get() as { id: number };
        db.prepare(`DELETE FROM projects WHERE id = ?`).run(row.id);
        replacementId = importProject(db, {
          family: 'plugin', projectPath: 'wp-plugins/alpha/dev', subProject: 'dev',
          translateUrl: `${ORIGIN}/projects/wp-plugins/alpha/dev/tr/default/`,
        }, { headers: {}, units: [{ ordinal: 0, msgid: 'owner' }] });
        expect(replacementId).toBe(row.id);
      },
    };
    await scan('plugin');
    const state = await run();
    expect(state.failedProjects).toBe(1);
    expect(uploads).toHaveLength(0);
    expect((db.prepare(`SELECT msgid FROM translation_units WHERE project_id = ?`).get(replacementId) as { msgid: string }).msgid).toBe('owner');
  });

  it('does not upload if ownership changes while fetching the import form', async () => {
    alpha();
    site.subs.alpha = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Cancel' }]) };
    let replacementId = 0;
    site.onImportForm = () => {
      const row = db.prepare(`SELECT id FROM projects`).get() as { id: number };
      db.prepare(`DELETE FROM projects WHERE id = ?`).run(row.id);
      replacementId = importProject(db, {
        family: 'plugin', projectPath: 'wp-plugins/alpha/dev', subProject: 'dev',
        translateUrl: `${ORIGIN}/projects/wp-plugins/alpha/dev/tr/default/`,
      }, { headers: {}, units: [{ ordinal: 0, msgid: 'owner' }] });
      expect(replacementId).toBe(row.id);
    };
    await scan('plugin');
    const state = await run();
    expect(state.failedProjects).toBe(1);
    expect(uploads).toHaveLength(0);
    expect((db.prepare(`SELECT msgid FROM translation_units WHERE project_id = ?`).get(replacementId) as { msgid: string }).msgid).toBe('owner');
  });

  it('leaves nothing recorded after a normal run', async () => {
    alpha();
    await scan('plugin');
    await run();

    expect(JSON.parse((db.prepare(`SELECT value FROM app_settings WHERE key = 'completion_temp_projects'`).get() as { value: string }).value)).toEqual([]);
  });
});

describe('rate limiting and failures before the POST', () => {
  it('waits out a cooldown after a rate-limited import and retries that step once', async () => {
    alpha();
    await scan('plugin');
    rateLimited.exports = 1;

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', failedProjects: 0 });
    expect(state.sent).toBe(4);
    expect(state.logs.some((l) => l.level === 'warn' && l.text.includes('istek sınırı (429)'))).toBe(true);
    expect(projectCount()).toBe(0);
  });

  it('halts after two rate-limited failures in a row, cleans up and requests no later card', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    await scan('plugin');
    rateLimited.exports = 99;

    const state = await run();

    expect(state).toMatchObject({ phase: 'error', running: false, sent: 0 });
    expect(state.error).toContain('istek sınırı');
    expect(uploads).toEqual([]);
    expect(projectCount()).toBe(0);
    expect(requests.some((r) => r.url.includes('wp-plugins/beta'))).toBe(false);
  });

  it('retries a 429 on the import form (nothing was posted) but not one on the POST itself', async () => {
    alpha();
    await scan('plugin');
    site.importFormStatuses = [429];

    const retried = await run();

    expect(retried).toMatchObject({ phase: 'done', failedProjects: 0 });
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev', 'wp-plugins/alpha/dev-readme']);

    uploads.length = 0;
    site.importPostStatus = 429;
    const posted = await run();

    expect(posted.failedProjects).toBe(1);
    expect(uploads).toHaveLength(1); // not retried: it may have been applied
    expect(logs('completion').some((l) => l.level === 'error' && l.message.includes('uygulanmış olabilir'))).toBe(true);
    expect(projectCount()).toBe(0);
  });

  it('says "gönderilmedi", not "may have been applied", when the failure came before the POST', async () => {
    alpha();
    await scan('plugin');
    site.importFormStatuses = [500];

    const state = await run();

    expect(state.failedProjects).toBe(1);
    expect(uploads).toEqual([]);
    const failure = logs('completion').filter((l) => l.level === 'error').pop()!;
    expect(failure.message).toContain('gönderilmedi');
    expect(failure.message).not.toContain('uygulanmış olabilir');
  });
});

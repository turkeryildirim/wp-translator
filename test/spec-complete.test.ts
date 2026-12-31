import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { sourceHash } from '../src/glossary/key.ts';
import { importProject } from '../src/project/import.ts';
import { startServer } from '../src/server/http.ts';
import { isTranslating, startTranslation, whenTranslationSettled } from '../src/server/translate.ts';
import { createRateLimitGuard, RateLimitHalt } from '../src/wporg/rateLimit.ts';
import { completionWorkerManager, sweepTemporaryProjects, type CompletionState } from '../src/wporg/completionWorker.ts';
import {
  chooseSubProjects,
  measurePlugin,
  parseCompletionList,
  parseStatsList,
  parseSubProjects,
  type SubProjectStat,
} from '../src/wporg/completionScan.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

/** Lets a test make the next PO exports fail the way a rate-limited site does (after fetchExport's own waits). */
const rateLimited = vi.hoisted(() => ({ exports: 0, after: 0 }));

vi.mock('../src/wporg/fetch.ts', async (original) => {
  const real = await original<typeof import('../src/wporg/fetch.ts')>();
  return {
    ...real,
    fetchExport: (url: string, options?: Parameters<typeof real.fetchExport>[1]) => {
      if (rateLimited.exports > 0 && rateLimited.after > 0) {
        rateLimited.after -= 1;
      } else if (rateLimited.exports > 0) {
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
/** Longer than `vi.waitFor`'s one second, for a loaded CI machine. */
const PATIENCE = { timeout: 10_000 };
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

/** A popular-projects stats page, rows in the order given (active installations on the real one). */
const statsPage = (family: 'plugin' | 'theme', rows: [slug: string, counts: Counts][]): string => {
  const seg = family === 'plugin' ? 'wp-plugins' : 'wp-themes';
  const cell = (column: string, value: number): string =>
    `<td data-column-title="${column}" data-sort-value="${value}"><a href="#">${value}</a></td>`;
  return `<table id="stats-table"><tbody>${rows
    .map(
      ([slug, [translated, fuzzy, untranslated, waiting]]) =>
        `<tr><th><a href="/projects/${seg}/${slug}/">Name ${slug}</a></th>${cell('Translated', translated)}${cell('Untranslated', untranslated)}${cell('Fuzzy', fuzzy)}${cell('Waiting', waiting)}</tr>`,
    )
    .join('')}</tbody></table>`;
};

interface Site {
  /** The popular-projects stats pages. */
  stats?: Partial<Record<'plugins' | 'themes', string>>;
  /** Cards of each list page, by family; a page past the end is empty. */
  lists: Record<'plugin' | 'theme', string[][]>;
  subs: Record<string, Partial<Record<Kind, Counts>>>;
  /** Called while a plugin's locale page is being fetched. */
  onPluginPage?: ((slug: string) => Promise<unknown>) | undefined;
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
  /** Called as the import POST arrives, before it is answered. */
  onImportPost?: (() => void) | undefined;
  /** Status the import POST answers with instead of success. */
  importPostStatus?: number | undefined;
  /** Statuses the next `-set-status` POSTs answer with (then success). */
  setStatusStatuses?: number[];
  /** Called for each `-set-status` POST, before it is answered. */
  onSetStatus?: (() => void) | undefined;
  /** Answers the next unfiltered export instead of the catalogue. */
  onFullExport?: (() => Response | undefined) | undefined;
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
    const stats = /^\/locale\/tr\/default\/stats\/(plugins|themes)\/$/.exec(path);
    if (stats) return html(site.stats?.[stats[1] as 'plugins' | 'themes'] ?? '');
    const plugin = /^\/locale\/tr\/default\/wp-plugins\/([^/]+)\/$/.exec(path);
    if (plugin) {
      await site.onPluginPage?.(plugin[1]!);
      return html(subTable(plugin[1]!, site.subs[plugin[1]!] ?? {}));
    }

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
      if (status === null) {
        const forced = site.onFullExport?.();
        if (forced) return forced;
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
      site.onSetStatus?.();
      const forced = site.setStatusStatuses?.shift();
      if (forced) return html('slow down', forced);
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
      site.onImportPost?.();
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
  effectivePercent: number;
  measuredOn?: 'stable' | 'dev';
  selectable: boolean;
  reason?: string;
  url: string;
}

let lastScan: Listed[] = [];
/** The projects a user would tick: every selectable one of the last list. */
const targetsOf = (): string[] => lastScan.filter((p) => p.selectable).map((p) => p.projectPath);

const completionStatus = async () => (await (await realFetch(`${base}/api/completion/status`)).json()) as CompletionState;

const listed = async () =>
  (await (await realFetch(`${base}/api/completion/projects`)).json()) as { family: string; projects: Listed[] };

/** Starts a list scan, waits for it to end and reads what it left: the list, or why there is none. */
const scan = async (family: string, extra: Record<string, unknown> = {}) => {
  const res = await post('/api/completion/scan', { family, pauseMs: 0, backoffMs: 1, ...extra });
  const answer = (await res.json()) as { error?: string };
  await completionWorkerManager.whenScanIdle();
  const state = (await completionStatus()).scan;
  const { projects } = await listed();
  lastScan = projects;
  return {
    status: res.status,
    body: { projects, error: answer.error ?? state.error, cancelled: state.cancelled },
  };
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

/** One plugin qualified by dev (stable is below the threshold), with a dev and a dev-readme to complete. */
const alpha = (): void => {
  site.lists.plugin = [[card('plugin', 'alpha', 99, 5)]];
  site.subs.alpha = {
    dev: [10, 0, 4, 0],
    'dev-readme': [3, 0, 1, 0],
    stable: [2, 0, 10, 0],
    'stable-readme': [0, 0, 3, 0],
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

/** Gives plugins a stable sub-project with this share translated, so that the list takes them. */
const stableAt = (percent: number, ...slugs: string[]): void => {
  for (const slug of slugs) site.subs[slug] = { stable: [percent, 0, 100 - percent, 0] };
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
  // No test here may spawn a real AI CLI, whichever route it starts a run through.
  db.exec(`UPDATE ai_agents SET command = '/nonexistent/' || id`);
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
  completionWorkerManager.stopScan();
  await completionWorkerManager.whenScanIdle();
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

  it('counts pending submissions once: the card includes them in "remaining"', () => {
    const coverage = (percent: number, remaining: number, waiting: number): number =>
      parseCompletionList(card('theme', 't', percent, remaining, waiting), 'theme')[0]!.effectivePercent;

    // A live theme: 76 current, 57 untranslated, 2 fuzzy; its card prints 56%, 59, 2.
    expect(coverage(56, 59, 2)).toBeCloseTo((100 * 77) / 134, 5);
    // 40 current, 60 without one, 10 of those pending: exactly at the threshold.
    expect(coverage(40, 60, 10)).toBe(50);
    expect(coverage(40, 60, 9)).toBeLessThan(50);
    // Everything left is pending.
    expect(coverage(40, 60, 60)).toBe(100);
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

  it('measures stable first, then dev, and never the readmes', () => {
    const row = (kind: SubProjectStat['kind'], translated: number, fuzzy: number, untranslated: number, waiting = 0): SubProjectStat => ({
      kind,
      translated,
      fuzzy,
      untranslated,
      waiting,
    });

    expect(measurePlugin([row('dev', 9, 0, 1), row('stable', 6, 0, 4)])).toEqual({ kind: 'stable', percent: 60 });
    expect(measurePlugin([row('stable', 4, 0, 6), row('dev', 3, 1, 5, 1)])).toEqual({ kind: 'dev', percent: 50 });
    expect(measurePlugin([row('stable', 499, 0, 501), row('dev', 499, 0, 501)])).toBeNull();
    expect(measurePlugin([row('stable', 0, 0, 0), row('dev', 1, 0, 1)])).toEqual({ kind: 'dev', percent: 50 });
    expect(measurePlugin([row('stable-readme', 10, 0, 0), row('dev-readme', 10, 0, 0)])).toBeNull();
    expect(measurePlugin([])).toBeNull();
  });

  it('chooses one side only, code before readme', () => {
    const kinds = (list: SubProjectStat[], side: 'stable' | 'dev') => chooseSubProjects(list, side).map((s) => s.kind);
    const all = [stat('stable-readme'), stat('dev-readme'), stat('dev'), stat('stable')];

    expect(kinds(all, 'stable')).toEqual(['stable', 'stable-readme']);
    expect(kinds(all, 'dev')).toEqual(['dev', 'dev-readme']);
    expect(kinds([stat('dev'), stat('stable-readme')], 'dev')).toEqual(['dev']);
    expect(kinds([], 'stable')).toEqual([]);
  });
});

// ───────── the popular lists

describe('the popular (top 500) scopes', () => {
  it('parses the recorded stats pages in page order, from the counts', () => {
    const plugins = parseStatsList(fixture('wporg-stats-plugins.html'), 'plugin');
    expect(plugins.map((p) => [p.slug, p.percent, p.remaining, p.waiting])).toEqual([
      ['elementor', 100, 0, 0],
      ['wordpress-seo', 100, 0, 0],
      ['really-simple-ssl', 28, 908, 0],
      ['hostinger', 54, 40, 0],
    ]);
    expect(plugins[1]!.name).toContain('Yoast SEO \u2013');
    expect(plugins[0]!.effectivePercent).toBe(100);

    const themes = parseStatsList(fixture('wporg-stats-themes.html'), 'theme');
    expect(themes.map((p) => [p.slug, p.remaining])).toEqual([
      ['astra', 0],
      ['hello-elementor', 0],
      ['yith-wonder', 275],
      ['vantage', 497],
    ]);
  });

  it('skips a row whose link leaves translate.wordpress.org or whose counts cannot be read', () => {
    const skipped: string[] = [];
    const html = fixture('wporg-stats-plugins.html')
      .replace('href="/projects/wp-plugins/elementor/"', 'href="https://evil.example/projects/wp-plugins/elementor/"')
      .replace('data-column-title="Untranslated" data-sort-value="908"', 'data-column-title="Untranslated"');
    const rows = parseStatsList(html, 'plugin', (what) => skipped.push(what));

    expect(rows.map((p) => p.slug)).toEqual(['wordpress-seo', 'hostinger']);
    expect(skipped).toHaveLength(2);
  });

  it('lists every plugin with work, below 50% too, in page order and on dev without a stable', async () => {
    site.stats = {
      plugins: statsPage('plugin', [
        ['low', [1, 0, 9, 0]],
        ['nostable', [3, 0, 1, 0]],
        ['readme-only', [10, 0, 0, 0]],
        ['done-side', [10, 0, 0, 0]],
        ['lag', [10, 0, 0, 0]],
      ]),
    };
    site.subs.low = { stable: [1, 0, 9, 0] };
    site.subs.nostable = { dev: [3, 0, 1, 0], 'dev-readme': [1, 0, 0, 0] };
    site.subs['readme-only'] = { stable: [10, 0, 0, 0], 'stable-readme': [2, 0, 3, 0] };
    // The chosen side has nothing to do, however much the other one has.
    site.subs['done-side'] = { stable: [10, 0, 0, 0], 'stable-readme': [2, 0, 0, 0], dev: [0, 0, 10, 0] };
    site.subs.lag = { stable: [10, 0, 0, 0], 'stable-readme': [0, 0, 0, 0] };

    const { body } = await scan('top-plugin');

    expect(body.projects.map((p) => [p.projectPath, p.measuredOn, p.remaining, (p as { readExports?: boolean }).readExports])).toEqual([
      ['wp-plugins/low', 'stable', 9, undefined],
      ['wp-plugins/nostable', 'dev', 1, undefined],
      ['wp-plugins/readme-only', 'stable', 3, undefined],
      ['wp-plugins/lag', 'stable', 0, true],
    ]);
    // Every plugin's page is read, whatever its row shows.
    expect(requests.filter((r) => /\/wp-plugins\/[^/]+\/$/.test(r.url))).toHaveLength(5);
    expect(requests.some((r) => r.url.includes('page='))).toBe(false);
    for (const request of requests) expect(request.cookie).toBeUndefined();
    expect((await completionStatus()).scan).toMatchObject({
      family: 'top-plugin',
      pageFamily: 'plugin',
      page: 1,
      pages: 1,
      checked: 5,
      total: 5,
      found: 4,
      finished: true,
    });
    expect((await listed()).family).toBe('top-plugin');
  });

  it('decides themes by their rows alone, with no threshold and a single request', async () => {
    site.stats = { themes: fixture('wporg-stats-themes.html') };
    const { body } = await scan('top-theme');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-themes/yith-wonder', 'wp-themes/vantage']);
    expect(requests.map((r) => [r.url, r.cookie])).toEqual([[`${ORIGIN}/locale/tr/default/stats/themes/`, undefined]]);
    expect((await completionStatus()).scan).toMatchObject({ family: 'top-theme', pageFamily: 'theme', page: 1, pages: 1 });
  });

  it('fails the scan when the stats page yields no rows', async () => {
    for (const family of ['top-plugin', 'top-theme']) {
      const { body } = await scan(family);

      expect(body.error).toContain('İstatistik sayfasında hiç proje okunamadı');
      expect(body.projects).toEqual([]);
      expect((await completionStatus()).scan).toMatchObject({ finished: false, cancelled: false });
    }
  });

  it('leaves no partial popular list when it is stopped or a plugin page fails', async () => {
    site.stats = { plugins: statsPage('plugin', [['a', [1, 0, 9, 0]], ['b', [1, 0, 9, 0]], ['c', [1, 0, 9, 0]]]) };
    stableAt(10, 'a', 'b', 'c');
    site.onPluginPage = (slug) => (slug === 'b' ? post('/api/completion/scan/stop', {}) : Promise.resolve());
    expect((await scan('top-plugin')).body).toMatchObject({ projects: [], cancelled: true });
    expect(requests.some((r) => r.url.endsWith('/wp-plugins/c/'))).toBe(false);

    site.onPluginPage = (slug) => (slug === 'b' ? Promise.reject(new Error('network down')) : Promise.resolve());
    const { body } = await scan('top-plugin');
    expect(body.projects).toEqual([]);
    expect(body.error).toContain('network down');
  });

  it('completes a project picked from a popular list', async () => {
    site.stats = { plugins: statsPage('plugin', [['pop', [1, 0, 9, 0]]]) };
    site.subs.pop = { stable: [1, 0, 9, 0] };
    site.exports['wp-plugins/pop/stable'] = { all: po([{ id: 'Close' }]) };
    await scan('top-plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', sent: 1, failedProjects: 0 });
    expect(uploads.map((u) => [u.projectPath, u.status])).toEqual([['wp-plugins/pop/stable', 'current']]);
    expect(projectCount()).toBe(0);
  });

  it('skips a plugin listed for a possibly lagging row when the exports hold nothing', async () => {
    site.stats = { plugins: statsPage('plugin', [['lag', [10, 0, 0, 0]]]) };
    site.subs.lag = { stable: [10, 0, 0, 0], 'stable-readme': [0, 0, 0, 0] };
    for (const kind of ['stable', 'stable-readme']) site.exports[`wp-plugins/lag/${kind}`] = { all: po([]) };
    await scan('top-plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', skippedProjects: 1, failedProjects: 0, sent: 0 });
    expect(uploads).toEqual([]);
    expect(projectCount()).toBe(0);
  });

  it('sends a source with several Sözlük translations to the model, not to Terim Bankası', async () => {
    const add = (source: string, translation: string, pos: string | null) =>
      db
        .prepare(
          `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos)
           VALUES (?, ?, ?, ?, 'owner', ?)`,
        )
        .run(sourceHash(source), source, tagId('plugin'), translation, pos);
    add('Close', 'Kapat', 'verb');
    add('Close', 'Yakın', 'adjective');
    add('Close', 'Kapanış', null);
    add('Open', 'Aç', 'verb');
    site.stats = { plugins: statsPage('plugin', [['pop', [1, 0, 9, 0]]]) };
    site.subs.pop = { stable: [1, 0, 9, 0] };
    site.exports['wp-plugins/pop/stable'] = { all: po([{ id: 'Close' }, { id: 'Open' }]) };
    await scan('top-plugin');

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', sent: 2 });
    expect(answered).toEqual(['Close']);
    expect(uploads[0]!.po).toContain('TR Close');
    expect(uploads[0]!.po).toContain('"Aç"');
  });

  it('leaves the 50% rule on the other scopes', async () => {
    site.lists.plugin = [[card('plugin', 'low', 10, 90)]];
    site.lists.theme = [[card('theme', 'tlow', 10, 90)]];
    site.subs.low = { stable: [10, 0, 90, 0] };
    const { body } = await scan('all');

    expect(body.projects).toEqual([]);
    expect(requests.some((r) => r.url.includes('/stats/'))).toBe(false);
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
    stableAt(99, 'full', 'near');
    site.subs.pending = { stable: [90, 0, 7, 3] };
    stableAt(50, 'half');
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => [p.projectPath, p.selectable, p.reason])).toEqual([
      ['wp-plugins/near', true, undefined],
      ['wp-plugins/pending', true, undefined],
      ['wp-plugins/half', true, undefined],
    ]);
    // A card with nothing to do costs no plugin-page request.
    expect(requests.some((r) => r.url.endsWith('/wp-plugins/full/'))).toBe(false);
    expect(body.projects[0]).toMatchObject({ percent: 99, remaining: 1, url: `${ORIGIN}/locale/tr/default/wp-plugins/near/` });
  });

  it('keeps scanning pages and includes a project when waiting/fuzzy work lifts a sub-project to 50%', async () => {
    site.lists.plugin = [
      [card('plugin', 'a', 90, 5), card('plugin', 'b', 49, 500), card('plugin', 'c', 70, 9)],
      [card('plugin', 'd', 40, 9)],
    ];
    stableAt(90, 'a');
    stableAt(49, 'b');
    stableAt(70, 'c');
    stableAt(40, 'd');
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/a', 'wp-plugins/c']);
    expect(requests.filter((r) => r.url.includes('/wp-plugins/?'))).toHaveLength(3);

    site.lists.plugin = [[card('plugin', 'pending-half', 49, 500, 500)]];
    site.subs['pending-half'] = { stable: [40, 0, 60, 0], dev: [40, 5, 50, 5] };
    const lifted = await scan('plugin');
    expect(lifted.body.projects.map((p) => [p.projectPath, p.measuredOn, p.effectivePercent])).toEqual([
      ['wp-plugins/pending-half', 'dev', 50],
    ]);
  });

  it('takes a plugin on its stable sub-project, whatever the card total says', async () => {
    site.lists.plugin = [[card('plugin', 'low', 38, 200), card('plugin', 'high', 80, 20)]];
    site.subs.low = { stable: [93, 0, 26, 0], dev: [10, 0, 90, 0] };
    site.subs.high = { stable: [49, 0, 51, 0], dev: [20, 0, 80, 0], 'stable-readme': [500, 0, 0, 0] };
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/low']);
    expect(body.projects[0]).toMatchObject({ measuredOn: 'stable', percent: 38, remaining: 26 });
    expect(Math.floor(body.projects[0]!.effectivePercent)).toBe(78);
  });

  it('does not let the readme sub-projects change what is listed', async () => {
    site.lists.plugin = [[card('plugin', 'in', 60, 20), card('plugin', 'out', 60, 20)]];
    for (const readme of [0, 100]) {
      const counts: Counts = [readme, 0, 100 - readme, 0];
      site.subs.in = { stable: [50, 0, 50, 0], 'dev-readme': counts, 'stable-readme': counts };
      site.subs.out = { stable: [49, 0, 51, 0], 'dev-readme': counts, 'stable-readme': counts };
      const { body } = await scan('plugin');

      expect(body.projects.map((p) => [p.projectPath, p.effectivePercent])).toEqual([['wp-plugins/in', 50]]);
    }
  });

  it('leaves out a plugin whose sub-project table cannot be read, and records it', async () => {
    site.lists.plugin = [[card('plugin', 'blank', 99, 2), card('plugin', 'fine', 99, 2)]];
    stableAt(99, 'fine');
    const { body } = await scan('plugin');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/fine']);
    const warnings = logs('completion').filter((l) => l.level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(warnings[0]!.message).toContain('blank: alt proje tablosu okunamadı');
  });

  it('fails the whole scan when a plugin page cannot be fetched, rather than listing part of it', async () => {
    site.lists.plugin = [[card('plugin', 'a', 90, 5), card('plugin', 'b', 90, 5)]];
    stableAt(90, 'a', 'b');
    await scan('plugin'); // an earlier list must not survive a failed scan
    site.onPluginPage = (slug) => (slug === 'b' ? Promise.reject(new Error('network down')) : Promise.resolve());

    const { status, body } = await scan('plugin');

    expect(status).toBe(202);
    expect(body.error).toContain('network down');
    expect(body.projects).toEqual([]);
    expect((await completionStatus()).scan).toMatchObject({ running: false, finished: false, cancelled: false });
    expect(logs('completion').filter((l) => l.level === 'error' && l.message.includes('network down'))).toHaveLength(1);
    expect((await post('/api/completion/start', { targets: ['wp-plugins/a'] })).status).toBe(400);
  });

  it('answers at once, reports progress, and refuses a second scan and a run meanwhile', async () => {
    site.lists.plugin = [[card('plugin', 'a', 90, 5), card('plugin', 'b', 90, 5)]];
    stableAt(90, 'a', 'b');
    await scan('plugin');
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reached: () => void = () => undefined;
    const atSecond = new Promise<void>((resolve) => {
      reached = resolve;
    });
    site.onPluginPage = (slug) => {
      if (slug !== 'b') return Promise.resolve();
      reached();
      return held;
    };

    const res = await post('/api/completion/scan', { family: 'plugin', pauseMs: 0 });
    expect(res.status).toBe(202);
    await atSecond;

    expect((await completionStatus()).scan).toMatchObject({
      running: true,
      finished: false,
      family: 'plugin',
      page: 1,
      pages: 10,
      checked: 1,
      found: 1,
    });
    expect((await listed()).projects).toEqual([]);
    expect((await post('/api/completion/scan', { family: 'theme' })).status).toBe(400);
    expect((await post('/api/completion/start', { targets: ['wp-plugins/a'], engine: 'claude' })).status).toBe(409);
    const app = (await (await realFetch(`${base}/api/app-status`)).json()) as { busy: boolean; completionScanning: boolean };
    expect(app).toMatchObject({ busy: true, completionScanning: true });

    release();
    await completionWorkerManager.whenScanIdle();

    expect((await completionStatus()).scan).toMatchObject({ running: false, finished: true, checked: 2, found: 2 });
    expect(await listed()).toMatchObject({ family: 'plugin', projects: [{ projectPath: 'wp-plugins/a' }, { projectPath: 'wp-plugins/b' }] });
  });

  it('stops between plugin pages', async () => {
    site.lists.plugin = [[card('plugin', 'a', 90, 5), card('plugin', 'b', 90, 5)]];
    stableAt(90, 'a', 'b');
    site.onPluginPage = () => post('/api/completion/scan/stop', {});

    const { body } = await scan('plugin');

    expect(body).toMatchObject({ projects: [], cancelled: true });
    expect(requests.some((r) => r.url.endsWith('/wp-plugins/a/'))).toBe(true);
    expect(requests.some((r) => r.url.endsWith('/wp-plugins/b/'))).toBe(false);
  });

  it('reads ten list pages at most', async () => {
    site.lists.plugin = Array.from({ length: 12 }, (_, page) => [card('plugin', `p${page + 1}`, 99 - page, 3)]);
    for (let n = 1; n <= 12; n += 1) stableAt(100 - n, `p${n}`);
    const { body } = await scan('plugin');

    expect(requests.filter((r) => r.url.includes('/wp-plugins/?'))).toHaveLength(10);
    expect(body.projects.map((p) => p.projectPath)).toEqual(Array.from({ length: 10 }, (_, n) => `wp-plugins/p${n + 1}`));
  });

  it('takes a project the live list shows on two pages once', async () => {
    site.lists.plugin = [[card('plugin', 'a', 90, 5)], [card('plugin', 'a', 90, 5), card('plugin', 'b', 80, 5)]];
    site.lists.theme = [[card('theme', 't', 98, 1)], [card('theme', 't', 98, 1)]];
    stableAt(90, 'a');
    stableAt(80, 'b');
    const { body } = await scan('all');

    expect(body.projects.map((p) => p.projectPath)).toEqual(['wp-themes/t', 'wp-plugins/a', 'wp-plugins/b']);
    expect(requests.filter((r) => r.url.endsWith('/wp-plugins/a/'))).toHaveLength(1);
  });

  it('ignores a lagging row on the other side', async () => {
    site.lists.plugin = [[card('plugin', 'lag', 50, 905)]];
    // The card counts more than the table, but the only all-zero row is dev's readme.
    site.subs.lag = { stable: [900, 0, 0, 0], 'stable-readme': [3, 0, 0, 0], dev: [0, 0, 900, 0], 'dev-readme': [0, 0, 0, 0] };
    const { body } = await scan('plugin');

    expect(body.projects).toEqual([]);
  });

  it('counts only the qualifying side: the-events-calendar has just its three stable readme strings', async () => {
    site.lists.plugin = [[card('plugin', 'the-events-calendar', 50, 4031)]];
    site.subs['the-events-calendar'] = {
      stable: [4025, 0, 0, 0],
      'stable-readme': [377, 0, 3, 0],
      dev: [0, 0, 4025, 0],
      'dev-readme': [377, 0, 3, 0],
    };
    const { body } = await scan('plugin');

    expect(body.projects).toHaveLength(1);
    expect(body.projects[0]).toMatchObject({ measuredOn: 'stable', effectivePercent: 100, remaining: 3, waiting: 0 });
  });

  it('does not list a plugin whose qualifying side has no work, however large the other side is', async () => {
    site.lists.plugin = [[card('plugin', 'done', 50, 900)]];
    // An all-zero row is not a lagging one when the table accounts for everything the card counts.
    site.subs.done = { stable: [900, 0, 0, 0], 'stable-readme': [0, 0, 0, 0], dev: [0, 0, 900, 0] };
    const { body } = await scan('plugin');

    expect(body.projects).toEqual([]);
  });

  it('merges plugins and themes for "all", sorted by percent', async () => {
    site.lists.plugin = [[card('plugin', 'pa', 97, 9)]];
    site.lists.theme = [[card('theme', 'tb', 99, 1)]];
    stableAt(97, 'pa');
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
        const plugin = /\/locale\/tr\/default\/wp-plugins\/([^/?]+)\/$/.exec(url);
        if (plugin) {
          // The same 99% for all; the fewest remaining decides.
          const counts: Counts = plugin[1] === 'learning-management-system' ? [495, 0, 5, 0] : [198, 0, 2, 0];
          return Promise.resolve(new Response(subTable(plugin[1]!, { stable: counts })));
        }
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
    stableAt(90, 'a');
    site.rateLimitOnce.add(`${ORIGIN}/locale/tr/default/wp-plugins/?s=&page=1&filter=percent-completed`);
    const { body } = await scan('plugin');

    expect(body.projects).toHaveLength(1);
    expect(requests.some((r) => r.url.endsWith('/wp-plugins/a/'))).toBe(true);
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
    stableAt(90, 'ok', 'pending');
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
    // alpha is qualified by dev, so its stable sub-projects are left alone despite their work.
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

  it('completes stable and its readme for a stable-qualified plugin, and leaves dev alone', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 8)]];
    site.subs.alpha = { dev: [1, 0, 3, 0], stable: [3, 0, 1, 0], 'dev-readme': [1, 0, 3, 0], 'stable-readme': [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/stable'] = { all: po([{ id: 'Stable code' }]) };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Stable readme' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/stable', 'wp-plugins/alpha/stable-readme']);
    expect(answered).toEqual(['Stable code', 'Stable readme']);
    expect(requests.some((r) => r.url.includes('/alpha/dev'))).toBe(false);
    expect(state).toMatchObject({ sent: 2, failedProjects: 0 });
    expect(projectCount()).toBe(0);
  });

  it('keeps the side the scan chose, even when the page says otherwise by the time of the run', async () => {
    alpha();
    await scan('plugin');
    site.subs.alpha = { ...site.subs.alpha, stable: [9, 0, 1, 0] };

    await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev', 'wp-plugins/alpha/dev-readme']);
    expect(requests.some((r) => r.url.includes('/alpha/stable'))).toBe(false);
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

  it('finds the untranslated strings from the exports when a row of the side lags behind the card', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1)]];
    site.subs.alpha = { dev: [10, 0, 0, 0], stable: [10, 0, 0, 0], 'dev-readme': [0, 0, 0, 0], 'stable-readme': [0, 0, 0, 0] };
    site.exports['wp-plugins/alpha/stable'] = { all: po([]), untranslated: po([]) };
    site.exports['wp-plugins/alpha/stable-readme'] = {
      all: po([{ id: 'Hidden readme line' }]),
      untranslated: po([{ id: 'Hidden readme line' }]),
    };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/stable-readme']);
    expect(uploads[0]!.po).toContain('TR Hidden readme line');
    expect(state).toMatchObject({ sent: 1, failedProjects: 0, skippedProjects: 0 });
    expect(requests.some((r) => r.url.includes('/alpha/dev'))).toBe(false);
    expect(projectCount()).toBe(0);
    expect(logs('completion').some((l) => l.level === 'warn' && l.message.includes('alt proje tablosu'))).toBe(true);
  });

  it('translates a lagging readme too when the code of the side has visible work', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 90, 2)]];
    site.subs.alpha = { stable: [10, 0, 1, 0], 'stable-readme': [0, 0, 0, 0] };
    site.exports['wp-plugins/alpha/stable'] = { all: po([{ id: 'Code line' }]) };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Hidden readme line' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/stable', 'wp-plugins/alpha/stable-readme']);
    expect(state).toMatchObject({ sent: 2, failedProjects: 0, skippedProjects: 0 });
  });

  it('skips a project whose exports confirm there is nothing untranslated', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1)]];
    site.subs.alpha = { stable: [10, 0, 0, 0], 'stable-readme': [0, 0, 0, 0] };
    site.exports['wp-plugins/alpha/stable'] = { all: po([]), untranslated: po([]) };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([]), untranslated: po([]) };
    await scan('plugin');

    const state = await run();

    expect(state).toMatchObject({ skippedProjects: 1, sent: 0, failedProjects: 0 });
    expect(uploads).toEqual([]);
    expect(requests.some((r) => r.url.includes('import-translations'))).toBe(false);
    expect(projectCount()).toBe(0);
  });

  it('does not send an owner edit made while the upstream state is re-checked', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 2)]];
    site.subs.alpha = { stable: [1, 0, 1, 0], 'stable-readme': [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/stable'] = {
      all: po([{ id: 'Code' }]),
      onUntranslated: () => {
        // The import fetches the untranslated export too; act on the later re-check only.
        if ((db.prepare(`SELECT COUNT(*) AS n FROM translation_units WHERE msgid = 'Code' AND state = 'ok'`).get() as { n: number }).n === 0) return;
        db.prepare(`UPDATE translation_units SET state = 'review', msgstr = 'Elle yazıldı' WHERE msgid = 'Code'`).run();
      },
    };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Readme' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/stable-readme']);
    expect(state).toMatchObject({ sent: 1, failedProjects: 0 });
  });

  it('sends neither the code nor the readme when stopped during the upstream re-check of the code', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 2)]];
    site.subs.alpha = { stable: [1, 0, 1, 0], 'stable-readme': [1, 0, 1, 0] };
    site.exports['wp-plugins/alpha/stable'] = {
      all: po([{ id: 'Code' }]),
      onUntranslated: () => {
        // The import fetches the untranslated export too; only a stop during the later re-check counts.
        if ((db.prepare(`SELECT COUNT(*) AS n FROM translation_units WHERE msgid = 'Code' AND state = 'ok'`).get() as { n: number }).n === 0) return;
        completionWorkerManager.stop();
      },
    };
    site.exports['wp-plugins/alpha/stable-readme'] = { all: po([{ id: 'Readme' }]) };
    await scan('plugin');

    const state = await run();

    expect(uploads).toEqual([]);
    // The readme is translated beside the code now; neither may go out.
    expect(answered).toContain('Code');
    expect(state).toMatchObject({ phase: 'stopped', sent: 0 });
    expect(projectCount()).toBe(0);
  });

  it('takes the stable side of a plugin without dev, and skips a readme with nothing untranslated', async () => {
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

  it('stops the whole run when the model fails and sends nothing from any unfinished sub-project', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    await scan('plugin');
    requests.length = 0; // the scan reads every plugin's page; only the run's requests count

    const state = await run({}, failing());

    expect(state).toMatchObject({ phase: 'error', running: false, sent: 0 });
    expect(state.error).toContain('model unreachable');
    expect(uploads).toEqual([]);
    expect(projectCount()).toBe(0);
    // A later card may already be imported (imports run beside the model); nothing of it goes out.
    expect(requests.filter((r) => r.method === 'POST')).toEqual([]);
    expect(logs('completion').filter((l) => l.level === 'error')).toHaveLength(1);
  });

  it('halts when the model fails on a waiting submission and sends nothing', async () => {
    site.lists.plugin = [[card('plugin', 'pend', 99, 0, 1), card('plugin', 'later', 90, 1)]];
    site.subs.pend = { stable: [5, 0, 1, 1] };
    stableAt(60, 'later');
    site.exports['wp-plugins/later/stable'] = { all: po([{ id: 'Later' }]) };
    site.exports['wp-plugins/pend/stable'] = {
      all: po([{ id: 'Waiting' }, { id: 'Fresh' }]),
      waiting: po([{ id: 'Waiting', str: 'Bekleyen' }]),
      untranslated: po([{ id: 'Fresh' }]),
    };
    await scan('plugin');

    const state = await run({}, failing());

    expect(state).toMatchObject({ phase: 'error', running: false, failedProjects: 0, projectsCompleted: 0 });
    expect(state.error).toContain('model unreachable');
    expect(state.error).toContain('hiçbir şey gönderilmedi');
    expect(uploads).toHaveLength(0);
    expect(requests.filter((r) => r.method === 'POST')).toHaveLength(0);
    expect(requests.some((r) => r.url.includes('/later/stable/') && r.url.includes('import-translations'))).toBe(false);
    expect(projectCount()).toBe(0);
  });

  it('stops while a waiting submission is being proposed, without an error', async () => {
    site.lists.plugin = [[card('plugin', 'pend', 99, 0, 1)]];
    site.subs.pend = { stable: [5, 0, 0, 1] };
    site.exports['wp-plugins/pend/stable'] = {
      all: po([{ id: 'Waiting' }]),
      waiting: po([{ id: 'Waiting', str: 'Bekleyen' }]),
      untranslated: po([]),
    };
    await scan('plugin');
    const model = blocking();
    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, model.provider);
    await model.inFlight;
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();

    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'stopped', running: false });
    expect(logs('completion').filter((row) => row.level === 'error')).toEqual([]);
    expect(uploads).toHaveLength(0);
    expect(projectCount()).toBe(0);
  });

  it('asks for no further batch after one fails', async () => {
    site.lists.plugin = [[card('plugin', 'big', 90, 80)]];
    site.subs.big = { stable: [900, 0, 80, 0] };
    site.exports['wp-plugins/big/stable'] = { all: po(Array.from({ length: 80 }, (_, n) => ({ id: `String ${n}` }))) };
    await scan('plugin');
    db.prepare(`UPDATE ai_agents SET lanes = 1 WHERE id = 'claude'`).run();
    let calls = 0;
    const counting: TranslationProvider = {
      name: 'stub',
      translate: () => {
        calls += 1;
        return Promise.reject(new Error('model unreachable'));
      },
    };
    try {
      const state = await run({}, counting);

      expect(calls).toBe(2);
      expect(state.phase).toBe('error');
      expect(uploads).toHaveLength(0);
    } finally {
      db.prepare(`UPDATE ai_agents SET lanes = 3 WHERE id = 'claude'`).run();
    }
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
    expect((await post('/api/completion/scan', { family: 'plugin' })).status).toBe(400);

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

    expect(status).toBe(202);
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

  it('waits the same way when a later export of the import (waiting, fuzzy, untranslated) is the limited one', async () => {
    alpha();
    await scan('plugin');
    rateLimited.after = 1; // the unfiltered export gets through, the waiting one does not
    rateLimited.exports = 1;

    const state = await run();

    expect(state).toMatchObject({ phase: 'done', failedProjects: 0, sent: 4 });
    expect(state.logs.some((l) => l.level === 'warn' && l.text.includes('istek sınırı (429)'))).toBe(true);
    expect(projectCount()).toBe(0);
  });

  it('halts after two rate-limited failures in a row, cleans up and requests no later card', async () => {
    alpha();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
    site.subs.beta = { dev: [1, 0, 1, 0] };
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'One' }]) };
    await scan('plugin');
    requests.length = 0; // the scan reads every plugin's page; only the run's requests count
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

describe('a rate-limited approval of a pending submission', () => {
  const pending = async (): Promise<void> => {
    alpha();
    const path = 'wp-plugins/alpha/dev-readme';
    const submission = { id: 'Readme line', str: 'tr Readme line' };
    site.exports[path] = { all: po([{ id: submission.id }]), waiting: po([submission]) };
    site.queue = { [path]: [{ id: 77, source: submission.id, translation: submission.str }] };
    await scan('plugin');
  };
  const statusPosts = (): number =>
    requests.filter((request) => request.method === 'POST' && request.url.includes('-set-status/')).length;

  it('is repeated once after the cooldown', async () => {
    await pending();
    site.setStatusStatuses = [429];

    const state = await run();

    expect(statusPosts()).toBe(2);
    expect(state).toMatchObject({ phase: 'done', failedProjects: 0, sent: 4 });
    expect(state.logs.some((l) => l.level === 'warn' && l.text.includes('istek sınırı (429)'))).toBe(true);
    expect(logs('completion').some((l) => l.message.includes('onaylanamadı'))).toBe(false);
  });

  it('halts the run when the retry is rate-limited too', async () => {
    await pending();
    site.setStatusStatuses = [429, 429];

    const state = await run();

    expect(statusPosts()).toBe(2);
    expect(state).toMatchObject({ phase: 'error', running: false });
    expect(state.error).toContain('istek sınırı');
    expect(logs('completion').filter((l) => l.level === 'error')).toHaveLength(1);
    expect(projectCount()).toBe(0);
  });
});

describe('approvals made before the run ends early', () => {
  const twoPending = async (): Promise<void> => {
    alpha();
    const path = 'wp-plugins/alpha/dev-readme';
    const rows = [{ id: 'Readme line', str: 'tr Readme line' }, { id: 'Second line', str: 'tr Second line' }];
    site.exports[path] = { all: po(rows.map((r) => ({ id: r.id }))), waiting: po(rows) };
    site.queue = { [path]: rows.map((r, n) => ({ id: 77 + n, source: r.id, translation: r.str })) };
    await scan('plugin');
  };
  const approvedLog = () => logs('completion').filter((l) => l.message.includes('1 bekleyen/fuzzy çeviri doğrudan onaylandı'));

  it('are counted once on a normal run', async () => {
    await twoPending();
    expect(await run()).toMatchObject({ phase: 'done', sent: 5 });
  });

  it('stay counted and logged when a rate limit halts the run partway', async () => {
    await twoPending();
    site.setStatusStatuses = [0, 429, 429];

    const state = await run();

    expect(state).toMatchObject({ phase: 'error', sent: 4 });
    expect(approvedLog()).toHaveLength(1);
  });

  it('stay counted and logged when the run is stopped partway', async () => {
    await twoPending();
    let posts = 0;
    site.onSetStatus = () => {
      posts += 1;
      if (posts < 2) return;
      completionWorkerManager.stop();
      throw new DOMException('aborted', 'AbortError');
    };

    const state = await run();

    expect(state).toMatchObject({ phase: 'stopped', sent: 4 });
    expect(approvedLog()).toHaveLength(1);
  });
});

describe('a stop during a rate-limited import', () => {
  it('ends at once as stopped and stores nothing', async () => {
    alpha();
    await scan('plugin');
    site.onFullExport = () => {
      setTimeout(() => completionWorkerManager.stop(), 20);
      return new Response('slow down', { status: 429, headers: { 'retry-after': '120' } });
    };

    const state = await run();

    expect(state).toMatchObject({ phase: 'stopped', running: false, failedProjects: 0 });
    expect(projectCount()).toBe(0);
  });
});

// ───────── persisted progress and resume

interface Progress {
  run: {
    id: string;
    status: string;
    error: string | null;
    resumable: boolean;
    resumableCount: number;
    config: Record<string, unknown>;
    counts: Record<string, number>;
  } | null;
  total: number;
  projects: {
    projectPath: string;
    status: string;
    note: string | null;
    percent: number;
    percentBefore: number | null;
    percentAfter: number | null;
    stringsTotal: number | null;
    sent: number;
    left: number;
    workDone: number;
    workTotal: number;
    subProjects: {
      projectPath: string;
      status: string;
      current: number;
      waiting: number;
      fuzzy: number;
      untranslated: number;
      sent: number;
    }[];
  }[];
}

const progress = async (query = '', at = base): Promise<Progress> =>
  (await (await realFetch(`${at}/api/pipeline/completion${query}`)).json()) as Progress;
const subOf = (view: Progress, path: string) => view.projects.flatMap((p) => p.subProjects).find((s) => s.projectPath === path)!;
const projectOf = (view: Progress, slug: string) => view.projects.find((p) => p.projectPath === `wp-plugins/${slug}`)!;

/** alpha (two sub-projects) and beta (one), listed in that order. */
const two = (): void => {
  alpha();
  site.lists.plugin = [[card('plugin', 'alpha', 99, 5), card('plugin', 'beta', 98, 1)]];
  site.subs.beta = { dev: [1, 0, 1, 0] };
  site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'Beta one' }]) };
};

const resume = async (model: TranslationProvider = provider()): Promise<CompletionState> => {
  completionWorkerManager.resume(db, {}, model);
  await completionWorkerManager.whenIdle();
  return completionWorkerManager.getState();
};

interface Crash {
  db?: Db;
  dir?: string;
}

/** The database as it is this instant: what a process killed now would leave behind. */
const snapshotInto = (target: Crash): (() => void) => () => {
  if (target.db) return;
  target.dir = mkdtempSync(join(tmpdir(), 'wpt-crash-'));
  writeFileSync(join(target.dir, 'db.sqlite'), db.serialize());
  target.db = openDb(join(target.dir, 'db.sqlite'));
};

/** Start a server on the copy (start-up reset and sweep), resume there, then hand the harness back. */
const resumeAfterCrash = async (crash: Crash, started: (copy: Db) => void = () => undefined) => {
  const copy = crash.db!;
  const live = db;
  db = copy;
  const restarted = startServer({ db: copy, port: 0 });
  await new Promise((resolve) => restarted.once('listening', resolve));
  const at = `http://127.0.0.1:${(restarted.address() as AddressInfo).port}`;
  try {
    const interrupted = await progress('', at);
    started(copy); // the server has started: interrupted runs reset, leftovers swept
    uploads.length = 0;
    requests.length = 0;
    answered.length = 0;
    completionWorkerManager.setScan([]);
    completionWorkerManager.resume(copy, {}, provider());
    await completionWorkerManager.whenIdle();
    return { interrupted, after: await progress('', at) };
  } finally {
    restarted.close();
    copy.close();
    rmSync(crash.dir!, { recursive: true, force: true });
    db = live;
  }
};

describe('persisted progress', () => {
  it('records the run with each sub-project, and counts what a confirmed send changed', async () => {
    alpha();
    await scan('plugin');

    const state = await run();
    const view = await progress();

    expect(view.run).toMatchObject({ id: state.runId, status: 'done', resumable: false, counts: { done: 1 } });
    expect(view.run!.config).toEqual({ engine: 'claude', model: expect.any(String), pauseMs: 0, backoffMs: 1, cooldownMs: 1 });
    expect(JSON.stringify(view)).not.toContain('real_cookie');
    const project = view.projects[0]!;
    expect(project).toMatchObject({ status: 'done', sent: state.sent, left: state.leftEmpty });
    expect(project.workDone).toBe(project.workTotal);
    // dev and dev-readme are worked on; the other side is not part of the record.
    expect(project.subProjects.map((s) => [s.projectPath, s.status])).toEqual([
      ['wp-plugins/alpha/dev', 'sent'],
      ['wp-plugins/alpha/dev-readme', 'sent'],
    ]);
    // dev: 5 strings, 1 translated upstream, 4 open, 1 of them blocked.
    expect(subOf(view, 'wp-plugins/alpha/dev')).toMatchObject({ current: 4, untranslated: 1, waiting: 0, fuzzy: 0, sent: 3 });
    expect(subOf(view, 'wp-plugins/alpha/dev-readme')).toMatchObject({ current: 1, untranslated: 0, sent: 1 });
    expect(project.stringsTotal).toBe(6);
    expect(project.percentBefore).toBeCloseTo(100 / 6);
    expect(project.percentAfter).toBeCloseTo(500 / 6);
    expect(project.percent).toBe(project.percentAfter);
  });

  it('counts an approved pending submission as sent and takes it out of waiting', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 0, 1)]];
    site.subs.alpha = { dev: [9, 0, 0, 1] };
    const waiting = po([{ id: 'Pending', str: 'TR Pending' }]);
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Pending' }]), waiting, untranslated: po([]) };
    site.queue = { 'wp-plugins/alpha/dev': [{ id: 7, source: 'Pending', translation: 'TR Pending' }] };
    await scan('plugin');

    await run();
    const view = await progress();

    expect(subOf(view, 'wp-plugins/alpha/dev')).toMatchObject({ status: 'sent', sent: 1, waiting: 0, current: 1 });
    expect(view.projects[0]).toMatchObject({ status: 'done', percentAfter: 100 });
  });

  it('replaces the previous run at a fresh start', async () => {
    two();
    await scan('plugin');
    const first = await run();
    const second = await run({ targets: ['wp-plugins/beta'] });
    const view = await progress();

    expect(view.run!.id).toBe(second.runId);
    expect(second.runId).not.toBe(first.runId);
    expect(view.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/beta']);
    expect(db.prepare(`SELECT count(*) AS n FROM pipeline_runs`).get()).toEqual({ n: 1 });
    expect(db.prepare(`SELECT count(*) AS n FROM pipeline_subprojects`).get()).toEqual({ n: 1 });
  });

  it('pages and filters the projects, failed ones first, and refuses an unknown status', async () => {
    two();
    await scan('plugin');
    site.importFormStatuses = [500];
    await run();

    const all = await progress();
    expect(all.total).toBe(2);
    expect(all.projects.map((p) => [p.projectPath, p.status])).toEqual([
      ['wp-plugins/alpha', 'failed'],
      ['wp-plugins/beta', 'done'],
    ]);
    const page = await progress('?limit=1&offset=1');
    expect(page.total).toBe(2);
    expect(page.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/beta']);
    const done = await progress('?status=done');
    expect(done.total).toBe(1);
    expect(done.projects.map((p) => p.projectPath)).toEqual(['wp-plugins/beta']);
    for (const p of all.projects) {
      expect(p.percent).toBeGreaterThanOrEqual(0);
      expect(p.percent).toBeLessThanOrEqual(100);
    }
    expect((await realFetch(`${base}/api/pipeline/completion?status=bogus`)).status).toBe(400);
    expect((await realFetch(`${base}/api/pipeline/completion?limit=-1`)).status).toBe(400);
  });

  it('sends nothing and halts when the sending state cannot be written', async () => {
    alpha();
    await scan('plugin');
    db.exec(`CREATE TRIGGER refuse_sending BEFORE UPDATE OF status ON pipeline_subprojects
             WHEN NEW.status = 'sending' BEGIN SELECT RAISE(FAIL, 'disk full'); END`);
    try {
      const state = await run();
      expect(uploads).toEqual([]);
      expect(state).toMatchObject({ phase: 'error', running: false, sent: 0 });
      expect(state.error).toContain('Gönderim durumu kaydedilemedi');
      expect(projectCount()).toBe(0);
      expect(subOf(await progress(), 'wp-plugins/alpha/dev').status).toBe('failed');
    } finally {
      db.exec(`DROP TRIGGER refuse_sending`);
    }
  });

  it('does the same work when the other progress writes fail, and logs that once', async () => {
    alpha();
    await scan('plugin');
    db.exec(`CREATE TRIGGER refuse_counts BEFORE UPDATE OF current_count ON pipeline_subprojects
             BEGIN SELECT RAISE(FAIL, 'disk full'); END`);
    try {
      const state = await run();
      expect(state).toMatchObject({ phase: 'done', sent: 4, failedProjects: 0 });
      expect(uploads).toHaveLength(2);
      expect(logs('completion').filter((l) => l.message.includes('İlerleme kaydı yazılamadı'))).toHaveLength(1);
    } finally {
      db.exec(`DROP TRIGGER refuse_counts`);
    }
  });
});

describe('resuming a run', () => {
  it('after a stop: keeps the run id, leaves done projects alone and carries the counters on', async () => {
    two();
    await scan('plugin');
    const stopper = blocking();
    const model: TranslationProvider = {
      name: 'stub',
      translate: (request, signal) =>
        request.items.some((i) => i.s === 'Beta one') ? stopper.provider.translate(request, signal) : provider().translate(request),
    };
    completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, targets: targetsOf() }, model);
    await stopper.inFlight;
    // alpha is sent beside beta's translation; stop only once it is through.
    await vi.waitFor(() => expect(completionWorkerManager.getState().projectsCompleted).toBe(1), PATIENCE);
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();

    const stopped = await progress();
    expect(stopped.run).toMatchObject({ status: 'stopped', resumable: true, resumableCount: 1 });
    expect(projectOf(stopped, 'alpha')).toMatchObject({ status: 'done', sent: 4 });
    expect(projectOf(stopped, 'beta')).toMatchObject({ status: 'queued' });
    expect(subOf(stopped, 'wp-plugins/beta/dev').status).toBe('queued');

    completionWorkerManager.setScan([]); // gone after a restart: the cards come from the record
    uploads.length = 0;
    requests.length = 0;
    const state = await resume();

    expect(state).toMatchObject({ runId: stopped.run!.id, phase: 'done', sent: 5, projectsTotal: 2, projectsCompleted: 2 });
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/beta/dev']);
    expect(requests.some((r) => r.url.includes('alpha'))).toBe(false);
    expect((await progress()).run).toMatchObject({ status: 'done', resumable: false, counts: { done: 2 } });
  });

  it('after a failed send: the model answers come from the AI memory, and a sent sub-project stays untouched', async () => {
    alpha();
    await scan('plugin');
    let forms = 0;
    site.onImportForm = () => {
      forms += 1;
      if (forms === 2) site.importFormStatuses = [500];
    };
    await run();
    const failed = await progress();
    expect(failed.run).toMatchObject({ status: 'done', resumable: true });
    expect(subOf(failed, 'wp-plugins/alpha/dev').status).toBe('sent');
    expect(subOf(failed, 'wp-plugins/alpha/dev-readme').status).toBe('failed');

    uploads.length = 0;
    requests.length = 0;
    answered.length = 0;
    const state = await resume();

    expect(answered).toEqual([]);
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev-readme']);
    expect(requests.some((r) => r.url.includes('/alpha/dev/'))).toBe(false);
    expect(state.sent).toBe(4);
    expect(projectOf(await progress(), 'alpha')).toMatchObject({ status: 'done', sent: 4 });
  });

  it('after a model error: the run is resumable and finishes with the tool the owner picks', async () => {
    two();
    await scan('plugin');
    await run({}, failing());
    expect((await progress()).run).toMatchObject({ status: 'error', resumable: true, resumableCount: 2 });

    // The HTTP route has no stub provider: the tool is pointed at a file that does not exist.
    const agent = db.prepare(`SELECT command, model, enabled FROM ai_agents WHERE id = 'codex'`).get() as {
      command: string;
      model: string;
      enabled: number;
    };
    // An earlier test leaves it switched off.
    db.prepare(`UPDATE ai_agents SET command = '/nonexistent/codex', enabled = 1 WHERE id = 'codex'`).run();
    try {
      const res = await post('/api/completion/resume', { engine: 'codex' });
      expect(res.status).toBe(200);
      await completionWorkerManager.whenIdle();
    } finally {
      db.prepare(`UPDATE ai_agents SET command = ? WHERE id = 'codex'`).run(agent.command);
    }
    expect((await progress()).run).toMatchObject({ status: 'error', resumable: true, config: { engine: 'codex', model: agent.model } });

    const state = await resume();
    db.prepare(`UPDATE ai_agents SET enabled = ? WHERE id = 'codex'`).run(agent.enabled);
    expect(state).toMatchObject({ phase: 'done', engine: 'codex', sent: 5 });
  });

  it('never re-sends an upload whose outcome is unknown', async () => {
    two();
    await scan('plugin');
    site.silentImport.add('alpha');
    await run();

    const view = await progress();
    expect(subOf(view, 'wp-plugins/alpha/dev').status).toBe('unverified');
    // The readme was never reached, so alpha is still to be finished.
    expect(projectOf(view, 'alpha').status).toBe('failed');

    site.silentImport.clear();
    uploads.length = 0;
    await resume();

    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev-readme']);
    const after = await progress();
    expect(projectOf(after, 'alpha').status).toBe('unverified');
    expect(after.run).toMatchObject({ resumable: false });
    expect((await post('/api/completion/resume', {})).status).toBe(400);
  });

  it('after a crash while the upload was in flight: that sub-project is unverified and is not sent again', async () => {
    two();
    await scan('plugin');
    const crash: Crash = {};
    site.onImportPost = snapshotInto(crash);
    await run();
    site.onImportPost = undefined;

    const { interrupted, after } = await resumeAfterCrash(crash);

    expect(interrupted.run).toMatchObject({ status: 'stopped', resumable: true });
    expect(interrupted.run!.error).toContain('Uygulama kapandığı');
    expect(subOf(interrupted, 'wp-plugins/alpha/dev').status).toBe('unverified');
    expect(projectOf(interrupted, 'alpha').status).toBe('queued');
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/alpha/dev-readme', 'wp-plugins/beta/dev']);
    expect(projectOf(after, 'alpha').status).toBe('unverified');
    expect(projectOf(after, 'beta').status).toBe('done');
  });

  it('after a crash while the model worked: the temporary project is swept and the work is done once', async () => {
    two();
    await scan('plugin');
    const crash: Crash = {};
    const take = snapshotInto(crash);
    await run({}, {
      name: 'stub',
      translate: async (request) => {
        if (request.items.some((i) => i.s === 'Beta one')) {
          await vi.waitFor(() => expect(completionWorkerManager.getState().projectsCompleted).toBe(1), PATIENCE);
          take();
        }
        return provider().translate(request);
      },
    });

    const { interrupted, after } = await resumeAfterCrash(crash);

    expect(projectOf(interrupted, 'alpha').status).toBe('done');
    expect(subOf(interrupted, 'wp-plugins/beta/dev').status).toBe('queued');
    expect(uploads.map((u) => u.projectPath)).toEqual(['wp-plugins/beta/dev']);
    expect(requests.some((r) => r.url.includes('alpha'))).toBe(false);
    expect(after.run).toMatchObject({ status: 'done', resumable: false });
  });

  it('refuses what it cannot resume', async () => {
    db.exec(`DELETE FROM pipeline_runs`);
    const refused = async (body: unknown): Promise<[number, string]> => {
      const res = await post('/api/completion/resume', body);
      return [res.status, ((await res.json()) as { error: string }).error];
    };
    expect(await refused({})).toEqual([400, 'Sürdürülecek bir tamamlama çalışması yok.']);
    expect((await progress()).run).toBeNull();
    expect((await refused({ targets: ['wp-plugins/alpha'] }))[0]).toBe(400);
    expect((await refused({ engine: 'gpt' }))[0]).toBe(400);
    expect((await refused({ model: 5 }))[0]).toBe(400);

    two();
    await scan('plugin');
    await run({}, failing());
    db.prepare(`UPDATE ai_agents SET enabled = 0 WHERE id = 'claude'`).run();
    try {
      const [status, error] = await refused({});
      expect(status).toBe(400);
      expect(error).toContain('artık etkin değil');
      expect((await refused({ engine: 'claude' }))[1]).toContain('etkin bir yapay zekâ aracı değil');
    } finally {
      db.prepare(`UPDATE ai_agents SET enabled = 1 WHERE id = 'claude'`).run();
    }

    const held = blocking();
    completionWorkerManager.resume(db, {}, held.provider);
    await held.inFlight;
    expect((await refused({}))[0]).toBe(409);
  });
});

describe('an unknown approval', () => {
  it('stays unverified when the upload after it fails before leaving', async () => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1, 1)]];
    site.subs.alpha = { dev: [8, 0, 1, 1] };
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'Pending' }, { id: 'Open' }]),
      waiting: po([{ id: 'Pending', str: 'TR Pending' }]),
      untranslated: po([{ id: 'Open' }]),
    };
    site.queue = { 'wp-plugins/alpha/dev': [{ id: 7, source: 'Pending', translation: 'TR Pending' }] };
    site.setStatusStatuses = [500];
    site.importFormStatuses = [500];
    await scan('plugin');

    await run();

    expect(uploads).toEqual([]);
    expect(subOf(await progress(), 'wp-plugins/alpha/dev').status).toBe('unverified');
  });
});

describe('refused and failed sends on resume', () => {
  /** One plugin with two pending submissions and nothing untranslated. */
  const pendingTwo = (): void => {
    site.lists.plugin = [[card('plugin', 'alpha', 99, 0, 2)]];
    site.subs.alpha = { dev: [8, 0, 0, 2] };
    const waiting = po([{ id: 'One', str: 'TR One' }, { id: 'Two', str: 'TR Two' }]);
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'One' }, { id: 'Two' }]), waiting, untranslated: po([]) };
    site.queue = {
      'wp-plugins/alpha/dev': [
        { id: 1, source: 'One', translation: 'TR One' },
        { id: 2, source: 'Two', translation: 'TR Two' },
      ],
    };
  };

  it.each([
    [403, 'failed'],
    [500, 'unverified'],
  ])('a pending approval answered %i leaves the sub-project %s', async (status, expected) => {
    pendingTwo();
    site.setStatusStatuses = [status];
    await scan('plugin');
    await run();
    const view = await progress();
    expect(subOf(view, 'wp-plugins/alpha/dev')).toMatchObject({ status: expected, sent: 1 });
    expect(projectOf(view, 'alpha').status).toBe(expected);
    expect(view.run!.resumable).toBe(expected === 'failed');
  });

  it('retries only the refused approval, not the one already sent', async () => {
    pendingTwo();
    site.setStatusStatuses = [403];
    await scan('plugin');
    await run();

    // Upstream now: "Two" was approved, "One" still waits.
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'One' }, { id: 'Two', str: 'TR Two' }]),
      waiting: po([{ id: 'One', str: 'TR One' }]),
      untranslated: po([]),
    };
    site.queue = { 'wp-plugins/alpha/dev': [{ id: 1, source: 'One', translation: 'TR One' }] };
    requests.length = 0;
    const state = await resume();

    expect(requests.filter((r) => r.method === 'POST' && r.url.includes('-set-status'))).toHaveLength(1);
    expect(state.sent).toBe(2);
    expect(projectOf(await progress(), 'alpha')).toMatchObject({ status: 'done', sent: 2 });
  });

  it('does not import again for a refused approval after the upload went through', async () => {
    pendingTwo();
    site.lists.plugin = [[card('plugin', 'alpha', 99, 1, 1)]];
    site.subs.alpha = { dev: [8, 0, 1, 1] };
    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'One' }, { id: 'New' }]),
      waiting: po([{ id: 'One', str: 'TR One' }]),
      untranslated: po([{ id: 'New' }]),
    };
    site.queue = { 'wp-plugins/alpha/dev': [{ id: 1, source: 'One', translation: 'TR One' }] };
    site.setStatusStatuses = [403];
    await scan('plugin');
    await run();
    expect(uploads).toHaveLength(1);
    expect(projectOf(await progress(), 'alpha')).toMatchObject({ status: 'failed', sent: 1 });

    site.exports['wp-plugins/alpha/dev'] = {
      all: po([{ id: 'One' }, { id: 'New', str: 'TR New' }]),
      waiting: po([{ id: 'One', str: 'TR One' }]),
      untranslated: po([]),
    };
    uploads.length = 0;
    await resume();
    expect(uploads).toHaveLength(0);
    expect(projectOf(await progress(), 'alpha')).toMatchObject({ status: 'done', sent: 2 });
  });

  it('restores the left and dropped counts of finished projects', async () => {
    two();
    site.exports['wp-plugins/alpha/dev'] = { all: po([{ id: 'Hello %s BLOCK' }]) };
    site.exports['wp-plugins/alpha/dev-readme'] = { all: po([{ id: 'Gone' }]), untranslated: po([]) };
    await scan('plugin');
    site.exports['wp-plugins/beta/dev'] = { all: po([{ id: 'Beta one' }]), untranslatedStatus: 500 };
    // The first full export of beta is the import; only the re-check fails.
    const first = await run();
    expect(first).toMatchObject({ leftEmpty: 1, droppedUpstream: 1 });
    delete site.exports['wp-plugins/beta/dev']!.untranslatedStatus;

    const state = await resume();
    expect(state).toMatchObject({ leftEmpty: 1, droppedUpstream: 1 });
  });

  it.each(['replaceRun', 'reopenRun'])('does not begin when %s fails', async (which) => {
    two();
    await scan('plugin');
    await run({}, failing());
    const before = (await progress()).run;
    expect(before).not.toBeNull();
    requests.length = 0;
    answered.length = 0;
    db.exec(`CREATE TRIGGER refuse BEFORE ${which === 'replaceRun' ? 'INSERT' : 'UPDATE'} ON pipeline_runs BEGIN SELECT RAISE(FAIL, 'disk full'); END`);
    try {
      expect(() =>
        which === 'replaceRun'
          ? completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, targets: targetsOf() }, provider())
          : completionWorkerManager.resume(db, {}, provider()),
      ).toThrow('Çalışma kaydı yazılamadı');
      expect(completionWorkerManager.getState().running).toBe(false);
      await completionWorkerManager.whenIdle();
      expect(requests).toEqual([]);
      expect(answered).toEqual([]);
      expect((await progress()).run).toEqual(before);
    } finally {
      db.exec(`DROP TRIGGER refuse`);
    }
  });
});

// ───────── several sub-projects at once

/** A model that answers only when the test says so. */
const controlled = () => {
  interface Call {
    sources: string[];
    signal: AbortSignal | undefined;
    answer: () => void;
    fail: () => void;
  }
  const calls: Call[] = [];
  const open = new Set<Call>();
  let most = 0;
  const model: TranslationProvider = {
    name: 'stub',
    translate: (request, signal) =>
      new Promise((resolve, reject) => {
        const call: Call = {
          sources: request.items.map((i) => i.s),
          signal,
          answer: () => {
            open.delete(call);
            resolve(request.items.map((i) => ({ i: i.i, t: `TR ${i.s}` })));
          },
          fail: () => {
            open.delete(call);
            reject(new Error('model unreachable'));
          },
        };
        signal?.addEventListener('abort', () => {
          open.delete(call);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        }, { once: true });
        calls.push(call);
        open.add(call);
        most = Math.max(most, open.size);
      }),
  };
  return {
    model,
    calls,
    open: () => open.size,
    most: () => most,
    /** Which project each request so far was for. */
    owners: () => calls.map((c) => c.sources[0]!.split(' ')[0]),
    asked: async (count: number) => vi.waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(count), PATIENCE),
    /** Answers whatever comes until the run is over. */
    async drain(): Promise<void> {
      let over = false;
      const idle = completionWorkerManager.whenIdle().then(() => (over = true));
      while (!over) {
        for (const call of [...open]) call.answer();
        await new Promise((resolve) => setTimeout(resolve, 2));
      }
      await idle;
    },
  };
};

/** Plugins with one stable sub-project each, `name → strings`. A string may be given verbatim. */
const plugins = async (spec: Record<string, number | string[]>): Promise<void> => {
  site.lists.plugin = [Object.keys(spec).map((slug, at) => card('plugin', slug, 99 - at, 1))];
  for (const [at, [slug, strings]] of Object.entries(spec).entries()) {
    const ids = typeof strings === 'number' ? Array.from({ length: strings }, (_, n) => `${slug} ${n}`) : strings;
    // A falling share, so the list keeps the order given whatever the sizes.
    site.subs[slug] = { stable: [(900 - at) * ids.length, 0, ids.length, 0] };
    site.exports[`wp-plugins/${slug}/stable`] = { all: po(ids.map((id) => ({ id }))) };
  }
  await scan('plugin');
  requests.length = 0;
};

const begin = (model: TranslationProvider): void => {
  completionWorkerManager.start(db, { engine: 'claude', pauseMs: 0, backoffMs: 1, cooldownMs: 1, staggerMs: 0, targets: targetsOf() }, model);
};

/** Waits until this many sub-projects are at the model. */
const translating = async (count: number): Promise<void> =>
  vi.waitFor(() => expect(completionWorkerManager.getState().active.filter((a) => a.step === 'Çevriliyor')).toHaveLength(count), PATIENCE);

/** Holds back every request `matches` picks until the returned release is called. */
const hold = (matches: (url: string, method: string) => boolean): { release: () => void; held: () => number } => {
  const inner = globalThis.fetch;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let held = 0;
  vi.stubGlobal('fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (matches(url, init?.method ?? 'GET')) {
      held += 1;
      await gate;
    }
    return inner(input, init);
  });
  return { release, held: () => held };
};

const slugsUploaded = (): string[] => uploads.map((u) => u.projectPath.split('/')[1]!);
const noLeftovers = (): void => {
  expect(projectCount()).toBe(0);
  expect(db.prepare(`SELECT value FROM app_settings WHERE key = 'completion_temp_projects'`).get()).toEqual({ value: '[]' });
  expect(completionWorkerManager.getState()).toMatchObject({ running: false, active: [], workers: { busy: 0 } });
};

describe('several sub-projects at once', () => {
  const lanes = (count: number): void => {
    db.prepare(`UPDATE ai_agents SET lanes = ? WHERE id = 'claude'`).run(count);
  };
  afterEach(() => lanes(3));

  it('fills free lanes with later sub-projects, serves the earliest first and never exceeds the lanes', async () => {
    lanes(2);
    await plugins({ one: 30, two: 30, three: 30 });
    const model = controlled();
    begin(model.model);
    await translating(3);
    await model.asked(2);

    expect(model.owners()).toEqual(['one', 'one']);
    const state = completionWorkerManager.getState();
    expect(state.workers).toEqual({ busy: 2, total: 2 });
    expect(state.active.map((a) => [a.name, a.subProject, a.unitsTotal])).toEqual([
      ['Name one', 'stable', 30],
      ['Name two', 'stable', 30],
      ['Name three', 'stable', 30],
    ]);

    // One of the first's two requests ends while the other is still out: the next card takes the lane.
    model.calls[0]!.answer();
    await model.asked(3);
    expect(model.owners()[2]).toBe('two');
    model.calls[2]!.answer();
    await model.asked(4);
    // Its second batch comes before anything of the third.
    expect(model.owners()[3]).toBe('two');
    expect(completionWorkerManager.getState().projectsProgress).toBeGreaterThan(0);

    await model.drain();
    expect(model.owners()).toEqual(['one', 'one', 'two', 'two', 'three', 'three']);
    expect(model.most()).toBe(2);
    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'done', sent: 90, projectsProgress: 3 });
    noLeftovers();
  });

  it.each([1, 2])('keeps translations and proposals together within %i lane(s)', async (count) => {
    lanes(count);
    site.lists.plugin = [[card('plugin', 'pend', 99, 0, 1), card('plugin', 'new', 98, 30), card('plugin', 'also', 97, 1, 1)]];
    for (const [slug, waiting] of [['pend', true], ['new', false], ['also', true]] as const) {
      const ids = Array.from({ length: waiting ? 3 : 30 }, (_, n) => `${slug} ${n}`);
      site.subs[slug] = { stable: [900, 0, waiting ? 0 : 30, waiting ? 3 : 0] };
      site.exports[`wp-plugins/${slug}/stable`] = waiting
        ? { all: po(ids.map((id) => ({ id }))), waiting: po(ids.map((id) => ({ id, str: `eski ${id}` }))), untranslated: po([]) }
        : { all: po(ids.map((id) => ({ id }))) };
    }
    await scan('plugin');
    const model = controlled();
    begin(model.model);
    await model.drain();

    expect(model.most()).toBe(count);
    expect(model.calls.flatMap((c) => c.sources)).toHaveLength(36);
    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'done', failedProjects: 0, projectsCompleted: 3 });
    expect(slugsUploaded().sort()).toEqual(['also', 'new', 'pend']);
    noLeftovers();
  });

  it('opens at most four sub-projects', async () => {
    await plugins({ a: 1, b: 1, c: 1, d: 1, e: 1, f: 1 });
    lanes(10);
    const model = controlled();
    /** Local projects already there as each import begins: with the new one, never more than four. */
    const before: number[] = [];
    site.onFullExport = () => {
      before.push(projectCount());
      return undefined;
    };
    begin(model.model);
    await translating(4);
    // The fifth card's page has been read, and its import waits for a free slot.
    await vi.waitFor(() => expect(requests.some((r) => r.url.includes('/wp-plugins/e/'))).toBe(true), PATIENCE);
    expect(before).toHaveLength(4);
    await model.drain();

    expect(before).toHaveLength(6);
    expect(Math.max(...before)).toBe(3);
    expect(slugsUploaded().sort()).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    noLeftovers();
  });

  it.each([1, 3])('asks a source two sub-projects share once (%i lanes)', async (count) => {
    lanes(count);
    await plugins({ one: ['Shared', 'one only'], two: ['Shared', 'two only'] });
    const model = controlled();
    begin(model.model);
    await translating(2);
    await model.drain();

    expect(model.calls.flatMap((c) => c.sources).sort()).toEqual(['Shared', 'one only', 'two only']);
    expect(uploads).toHaveLength(2);
    for (const upload of uploads) expect(upload.po).toContain('msgstr "TR Shared"');
    noLeftovers();
  });

  it('after a model failure: no new request, finished ones are still sent, the rest stays queued', async () => {
    await plugins({ one: 1, two: 1, three: 60, four: 1, five: 1 });
    const post = hold((url, method) => method === 'POST' && url.includes('/one/stable/'));
    const model = controlled();
    begin(model.model);
    await translating(4);
    await model.asked(3);
    expect(model.owners()).toEqual(['one', 'two', 'three']);

    model.calls[0]!.answer();
    await model.asked(4);
    await vi.waitFor(() => expect(post.held()).toBe(1), PATIENCE);
    model.calls[1]!.fail();
    await model.asked(5); // the failed batch's one retry
    model.calls[4]!.fail();
    await vi.waitFor(() => expect(completionWorkerManager.getState().workers.busy).toBe(2), PATIENCE);
    expect(completionWorkerManager.getState().running).toBe(true);
    model.calls[2]!.answer();
    model.calls[3]!.answer();
    post.release();
    await completionWorkerManager.whenIdle();

    expect(model.calls).toHaveLength(5); // neither three's last batch nor four's was asked
    expect(slugsUploaded()).toEqual(['one']);
    // What was in flight reached the AI memory.
    expect(db.prepare(`SELECT count(*) AS n FROM ai_memory WHERE source_text LIKE 'three %'`).get()).toEqual({ n: 50 });
    const state = completionWorkerManager.getState();
    expect(state).toMatchObject({ phase: 'error', running: false, sent: 1, failedProjects: 0, projectsCompleted: 1 });
    expect(state.error).toContain('model unreachable');
    expect(logs('completion').filter((l) => l.level === 'error')).toHaveLength(1);
    const view = await progress();
    for (const slug of ['two', 'three', 'four', 'five']) expect(projectOf(view, slug).status).toBe('queued');
    for (const slug of ['two', 'three']) expect(subOf(view, `wp-plugins/${slug}/stable`).status).toBe('queued');
    expect(projectOf(view, 'one').status).toBe('done');
    noLeftovers();
  });

  it('on stop with four open: aborts every request, sends nothing and leaves nothing behind', async () => {
    lanes(4);
    await plugins({ a: 1, b: 1, c: 1, d: 1, e: 1 });
    const model = controlled();
    begin(model.model);
    await model.asked(4);
    const ids = db.prepare(`SELECT id FROM projects ORDER BY id`).all() as { id: number }[];
    expect(ids.map((p) => isTranslating(p.id))).toEqual([true, true, true, true]);
    expect(isTranslating()).toBe(false); // the review screen's own run
    expect((await realFetch(`${base}/api/projects/${ids[0]!.id}`, { method: 'DELETE' })).status).toBe(409);
    expect((await post(`/api/projects/${ids[0]!.id}/translate`, {})).status).toBe(409);

    completionWorkerManager.stop();
    expect(completionWorkerManager.getState()).toMatchObject({ running: true, phase: 'stopping' });
    await completionWorkerManager.whenIdle();

    expect(model.calls.every((c) => c.signal?.aborted)).toBe(true);
    expect(uploads).toEqual([]);
    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'stopped', sent: 0 });
    expect(logs('completion').filter((l) => l.level === 'error')).toEqual([]);
    expect((await progress()).run).toMatchObject({ status: 'stopped', resumableCount: 5 });
    expect(ids.map((p) => isTranslating(p.id))).toEqual([false, false, false, false]);
    noLeftovers();
  });

  it('never writes the proposals of a deleted temporary project onto the one that took over its unit ids', async () => {
    lanes(2);
    site.lists.plugin = [[card('plugin', 'pend', 99, 0, 3), card('plugin', 'next', 98, 3)]];
    const names = (slug: string): string[] => [0, 1, 2].map((n) => `${slug} ${n}`);
    site.subs.pend = { stable: [900, 0, 0, 3] };
    site.exports['wp-plugins/pend/stable'] = {
      all: po(names('pend').map((id) => ({ id }))),
      waiting: po(names('pend').map((id) => ({ id, str: `eski ${id}` }))),
      untranslated: po([]),
    };
    site.subs.next = { stable: [900, 0, 3, 0] };
    site.exports['wp-plugins/next/stable'] = { all: po(names('next').map((id) => ({ id }))) };
    await scan('plugin');
    const page = hold((url) => url.endsWith('/wp-plugins/next/'));
    const model = controlled();
    begin(model.model);
    await model.asked(1);
    await vi.waitFor(() => expect(page.held()).toBe(1), PATIENCE);
    const unitIds = () => (db.prepare(`SELECT id FROM translation_units ORDER BY id`).all() as { id: number }[]).map((u) => u.id);
    const before = unitIds();

    const { id } = db.prepare(`SELECT id FROM projects`).get() as { id: number };
    expect((await realFetch(`${base}/api/projects/${id}`, { method: 'DELETE' })).status).toBe(200);
    page.release();
    await model.asked(2); // `next` is imported and has taken its snapshot
    expect(unitIds()).toEqual(before);
    model.calls[0]!.answer();
    await vi.waitFor(() => expect(completionWorkerManager.getState().failedProjects).toBe(1), PATIENCE);
    await model.drain();

    expect(slugsUploaded()).toEqual(['next']);
    expect(uploads[0]!.po).toContain('msgstr "TR next 0"');
    expect(uploads[0]!.po).not.toContain('pend');
    noLeftovers();
  });

  it('on a rate-limit halt with several open: nothing more is sent and everything unwinds, with one error', async () => {
    await plugins({ a: 1, b: 1, c: 1, d: 1, e: 1 });
    const page = hold((url) => url.endsWith('/wp-plugins/d/'));
    const model = controlled();
    begin(model.model);
    await model.asked(3);
    await vi.waitFor(() => expect(page.held()).toBe(1), PATIENCE);
    rateLimited.exports = 99;
    page.release();
    await completionWorkerManager.whenIdle();

    const state = completionWorkerManager.getState();
    expect(state).toMatchObject({ phase: 'error', running: false, sent: 0 });
    expect(state.error).toContain('istek sınırı');
    expect(model.calls.every((c) => c.signal?.aborted)).toBe(true);
    expect(uploads).toEqual([]);
    expect(logs('completion').filter((l) => l.level === 'error')).toHaveLength(1);
    const view = await progress();
    expect(['a', 'b', 'c'].map((slug) => projectOf(view, slug).status)).toEqual(['queued', 'queued', 'queued']);
    expect(projectOf(view, 'd').status).toBe('failed');
    noLeftovers();
  });

  it('a halt elsewhere keeps a waiting upload back but does not cut a POST that already left', async () => {
    await plugins({ a: 1, b: 1, c: 1 });
    const posting = hold((url, method) => method === 'POST' && url.includes('/a/stable/'));
    const page = hold((url) => url.endsWith('/wp-plugins/c/'));
    const model = controlled();
    begin(model.model);
    await model.asked(1);
    model.calls[0]!.answer();
    await vi.waitFor(() => expect(posting.held()).toBe(1), PATIENCE);
    await model.asked(2);
    model.calls[1]!.answer();
    await vi.waitFor(() => expect(page.held()).toBe(1), PATIENCE);
    rateLimited.exports = 99;
    page.release();
    await vi.waitFor(() => expect(completionWorkerManager.getState().error).toContain('istek sınırı'), PATIENCE);
    expect(completionWorkerManager.getState().running).toBe(true);
    posting.release();
    await completionWorkerManager.whenIdle();

    expect(slugsUploaded()).toEqual(['a']);
    expect(completionWorkerManager.getState()).toMatchObject({ phase: 'error', sent: 1 });
    expect(projectOf(await progress(), 'b').status).toBe('queued');
    noLeftovers();
  });

  it('sends one at a time, the earliest waiting first, each re-checked immediately before its POST', async () => {
    await plugins({ a: 1, b: 1, c: 1 });
    const posting = hold((url, method) => method === 'POST' && url.includes('/c/stable/'));
    const model = controlled();
    begin(model.model);
    await translating(3);
    await model.asked(3);
    requests.length = 0;

    model.calls[2]!.answer(); // c is ready first and takes the free lane
    await vi.waitFor(() => expect(posting.held()).toBe(1), PATIENCE);
    model.calls[1]!.answer();
    model.calls[0]!.answer();
    await vi.waitFor(() => expect(completionWorkerManager.getState().active.filter((s) => s.step === 'Gönderim bekliyor')).toHaveLength(2), PATIENCE);
    posting.release();
    await completionWorkerManager.whenIdle();

    expect(slugsUploaded()).toEqual(['c', 'a', 'b']);
    const steps = requests
      .filter((r) => r.url.includes('/projects/'))
      .map((r) => {
        const url = new URL(r.url);
        return `${r.method} ${url.pathname.split('/')[3]} ${url.searchParams.get('filters[status]') ?? url.pathname.split('/')[7]}`;
      });
    const send = (slug: string): string[] => [
      `GET ${slug} untranslated`,
      `GET ${slug} waiting`,
      `GET ${slug} fuzzy`,
      `GET ${slug} import-translations`,
      `POST ${slug} import-translations`,
    ];
    // c's POST is the held one: the stub records it only when released.
    expect(steps).toEqual([...send('c'), ...send('a'), ...send('b')]);
    noLeftovers();
  });

  it('after a crash with four open, one mid-upload: swept, never sent twice, the rest done once', async () => {
    lanes(4);
    await plugins({ a: 1, b: 1, c: 1, d: 1, e: 1 });
    const model = controlled();
    const crash: Crash = {};
    site.onImportPost = snapshotInto(crash);
    begin(model.model);
    await model.asked(4);
    model.calls[0]!.answer(); // a goes out while b, c and d stay at the model
    await vi.waitFor(() => expect(uploads).toHaveLength(1), PATIENCE);
    completionWorkerManager.stop();
    await completionWorkerManager.whenIdle();
    site.onImportPost = undefined;
    expect(crash.db!.prepare(`SELECT count(*) AS n FROM projects`).get()).toEqual({ n: 4 });

    let sweeps: unknown[] = [];
    const { interrupted, after } = await resumeAfterCrash(crash, (copy) => {
      sweeps = copy.prepare(`SELECT message FROM system_logs WHERE message LIKE '%geçici proje silindi%'`).all();
    });

    expect(sweeps).toEqual([{ message: 'Önceki bir çalışmadan kalan 4 geçici proje silindi.' }]);
    expect(interrupted.run).toMatchObject({ status: 'stopped', resumable: true, resumableCount: 4 });
    expect(subOf(interrupted, 'wp-plugins/a/stable').status).toBe('unverified');
    expect(['b', 'c', 'd'].map((slug) => subOf(interrupted, `wp-plugins/${slug}/stable`).status)).toEqual(['queued', 'queued', 'queued']);
    expect(slugsUploaded().sort()).toEqual(['b', 'c', 'd', 'e']);
    expect(projectOf(after, 'a').status).toBe('unverified');
    expect(after.run).toMatchObject({ status: 'done', resumable: false, counts: { done: 4, unverified: 1 } });
  });
});

describe('one 429 wave seen by two lanes', () => {
  const limited = (): Error => Object.assign(new Error('429'), { name: 'RateLimited' });
  /** A step that fails with a 429 `times` times, then succeeds. */
  const step = (times: number) => {
    let left = times;
    return () => (left-- > 0 ? Promise.reject(limited()) : Promise.resolve('ok'));
  };

  it('is not two failures in a row, and is waited out once', async () => {
    const waits: string[] = [];
    const guard = createRateLimitGuard({ cooldownMs: 5, onWait: (text) => waits.push(text) });

    await expect(Promise.all([guard('import', step(1)), guard('send', step(1))])).resolves.toEqual(['ok', 'ok']);
    expect(waits).toHaveLength(2);
  });

  it('still halts a step whose retry is limited too, whatever the other lane does', async () => {
    const guard = createRateLimitGuard({ cooldownMs: 1, onWait: () => undefined });
    const [first, second] = await Promise.allSettled([guard('import', step(2)), guard('send', step(0))]);

    expect(first).toMatchObject({ status: 'rejected', reason: expect.any(RateLimitHalt) });
    expect(second).toMatchObject({ status: 'fulfilled' });
  });
});

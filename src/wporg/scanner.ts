import * as cheerio from 'cheerio';
import { resolveWporgUrl } from './reviewer.ts';
import { RateLimited } from './fetch.ts';
import { wporgFetch } from './limiter.ts';
import { createRateLimitGuard, type RateLimitGuard } from './rateLimit.ts';

/** The kinds of project the queue walks: `wp-plugins/…`, `wp-themes/…`, `patterns/…`. */
export type QueueFamily = 'plugin' | 'theme' | 'patterns';

/** The path segment translate.wordpress.org uses for each family. */
export const FAMILY_SEGMENT: Record<QueueFamily, string> = {
  plugin: 'wp-plugins',
  theme: 'wp-themes',
  patterns: 'patterns',
};

/** The project a target belongs to, e.g. `wp-plugins/akismet` (no sub-project). */
export const projectKey = (family: QueueFamily, slug: string): string => `${FAMILY_SEGMENT[family]}/${slug}`;

/** The only shape a project key may have; anything else is not a known project. */
export const PROJECT_KEY_PATTERN = /^(wp-plugins|wp-themes|patterns)\/[A-Za-z0-9._-]+$/;

export interface QueueProject {
  family: QueueFamily;
  slug: string;
  name: string;
  waitingCount: number;
  url: string;
}

export interface QueueTarget {
  family: QueueFamily;
  slug: string;
  name: string;
  /** The project's own page on translate.wordpress.org (what the owner opens). */
  projectUrl?: string | undefined;
  subProject?: string | undefined;
  projectPath: string;
  queueUrl: string;
  status: 'waiting' | 'fuzzy';
  count: number;
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

const PAIRS: readonly [string, string][] = [
  ['dev', 'stable'],
  ['dev-readme', 'stable-readme'],
];

export function decodeHtml(str: string): string {
  return str
    .replace(/&#(\d+);/g, (_, code: string) => {
      const num = Number(code);
      return Number.isFinite(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : _;
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const num = parseInt(hex, 16);
      return Number.isFinite(num) && num >= 0 && num <= 0x10ffff ? String.fromCodePoint(num) : _;
    })
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&#8211;/g, '–')
    .replace(/&#8212;/g, '—')
    .replace(/&hellip;/g, '…')
    .replace(/&minus;/g, '-')
    .trim();
}

function parseCount(text?: string | null): number {
  if (!text) return 0;
  const digits = text.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : 0;
}

/**
 * Parses projects from a locale overview listing using Cheerio
 * (e.g. /locale/tr/default/wp-plugins/?filter=strings-waiting-and-fuzzy).
 */
export function parseWaitingProjects(
  html: string,
  family: QueueFamily,
  /** Told about each listing link that left translate.wordpress.org and was skipped. */
  onSkipped?: (href: string) => void,
): QueueProject[] {
  const $ = cheerio.load(html);
  const projects: QueueProject[] = [];

  $('.project').each((_, el) => {
    const $proj = $(el);
    const $link = $proj.find('.project-name a').first();
    const rawUrl = $link.attr('href') ?? '';
    const rawName = $link.text().trim();
    const rawWaiting = $proj.find('.project-status-waiting .project-status-value').first().text().trim();

    // The patterns listing links straight to `/projects/patterns/<slug>/tr/default/`
    // (with a filter query) instead of to the locale page the plugin and theme
    // listings use, so both shapes are read.
    const segment = FAMILY_SEGMENT[family];
    const slugMatch =
      new RegExp(`/locale/tr/default/${segment}/([^/?#]+)/`, 'i').exec(rawUrl) ??
      new RegExp(`/projects/${segment}/([^/?#]+)/tr/default/`, 'i').exec(rawUrl);
    const slug = slugMatch && slugMatch[1] ? slugMatch[1] : '';
    if (!slug) return;

    const waitingCount = parseCount(rawWaiting);
    const name = decodeHtml(rawName);
    // The session cookie goes to this URL, so it must be on translate.wordpress.org.
    const fullUrl = resolveWporgUrl(rawUrl);
    if (!fullUrl) {
      onSkipped?.(rawUrl);
      return;
    }
    // Per-project detail page: always the locale page, which carries the
    // waiting and fuzzy counts as separate columns.
    const detailUrl = resolveWporgUrl(`/locale/tr/default/${segment}/${slug}/`) ?? fullUrl;

    projects.push({
      family,
      slug,
      name,
      waitingCount,
      url: detailUrl,
    });
  });

  return projects;
}

/**
 * Whether a project page carries the stats table the counts are read from.
 * Without it, "no target" says nothing about what is pending.
 */
function hasStatsTable(html: string, family: QueueFamily): boolean {
  const $ = cheerio.load(html);
  const scope = family === 'plugin' ? $('tr').has('td.set-name a') : $.root();
  return scope.find('td.stats.waiting').length > 0 && scope.find('td.stats.fuzzy').length > 0;
}

/**
 * Chooses active sub-project targets for a project using Cheerio.
 * For plugins: balances trunk (dev) and released (stable) queues using chooseSets logic.
 * For themes: uses the root theme project set.
 */
export function parseSubProjectTargets(
  html: string,
  family: QueueFamily,
  slug: string,
  name: string,
  projectUrl?: string,
): QueueTarget[] {
  const $ = cheerio.load(html);
  const targets: QueueTarget[] = [];

  // Themes and patterns have one set and no dev/stable sub-projects.
  if (family === 'theme' || family === 'patterns') {
    const fuzzy = parseCount($('td.stats.fuzzy a, td.stats.fuzzy').first().text());
    const waiting = parseCount($('td.stats.waiting a, td.stats.waiting').first().text());
    const projectPath = projectKey(family, slug);
    const baseUrl = `https://translate.wordpress.org/projects/${projectPath}/tr/default/`;

    if (waiting > 0) {
      targets.push({
        family,
        slug,
        name,
        ...(projectUrl ? { projectUrl } : {}),
        projectPath,
        queueUrl: `${baseUrl}?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=waiting`,
        status: 'waiting',
        count: waiting,
      });
    }
    if (fuzzy > 0) {
      targets.push({
        family,
        slug,
        name,
        ...(projectUrl ? { projectUrl } : {}),
        projectPath,
        queueUrl: `${baseUrl}?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=fuzzy`,
        status: 'fuzzy',
        count: fuzzy,
      });
    }
    return targets;
  }

  // Plugin sub-projects table
  const subProjects: Record<string, { waiting: number; fuzzy: number; path: string }> = {};

  $('tr').each((_, el) => {
    const $tr = $(el);
    const $link = $tr.find('td.set-name a').first();
    const href = $link.attr('href') ?? '';
    if (!href) return;

    const fuzzy = parseCount($tr.find('td.stats.fuzzy a, td.stats.fuzzy').first().text());
    const waiting = parseCount($tr.find('td.stats.waiting a, td.stats.waiting').first().text());

    const kindMatch = /^\/projects\/wp-plugins\/[^/]+\/([^/]+)\//.exec(href);
    const kind = kindMatch && kindMatch[1] ? kindMatch[1] : '';
    if (!kind) return;

    const pathMatch = /\/projects\/(.+?)\/tr\/default\//.exec(href);
    const projectPath = pathMatch && pathMatch[1] ? pathMatch[1] : `wp-plugins/${slug}/${kind}`;

    subProjects[kind] = { waiting, fuzzy, path: projectPath };
  });

  // Choose sets between trunk and released pairs
  const pendingByKind: Record<string, number> = {};
  for (const [kind, stats] of Object.entries(subProjects)) {
    pendingByKind[kind] = stats.waiting + stats.fuzzy;
  }

  const chosenKinds: string[] = [];
  for (const [trunk, released] of PAIRS) {
    const onTrunk = pendingByKind[trunk] ?? 0;
    const onReleased = pendingByKind[released] ?? 0;
    if (onTrunk === 0 && onReleased === 0) continue;
    chosenKinds.push(onReleased > onTrunk ? released : trunk);
  }

  for (const kind of chosenKinds) {
    const set = subProjects[kind];
    if (!set) continue;
    const baseUrl = `https://translate.wordpress.org/projects/${set.path}/tr/default/`;

    if (set.waiting > 0) {
      targets.push({
        family: 'plugin',
        slug,
        name,
        ...(projectUrl ? { projectUrl } : {}),
        subProject: kind,
        projectPath: set.path,
        queueUrl: `${baseUrl}?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=waiting`,
        status: 'waiting',
        count: set.waiting,
      });
    }
    if (set.fuzzy > 0) {
      targets.push({
        family: 'plugin',
        slug,
        name,
        ...(projectUrl ? { projectUrl } : {}),
        subProject: kind,
        projectPath: set.path,
        queueUrl: `${baseUrl}?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=fuzzy`,
        status: 'fuzzy',
        count: set.fuzzy,
      });
    }
  }

  return targets;
}

export interface ScanOptions {
  cookie: string;
  family?: QueueFamily | 'all' | undefined;
  /** Project keys (`wp-plugins/slug`); when set, every other project's detail page is left unfetched. */
  only?: ReadonlySet<string> | undefined;
  signal?: AbortSignal | undefined;
  /** Receives what the scan skipped or could not read, so it reaches the logs. */
  onLog?: ((level: 'info' | 'warn', text: string, details?: unknown) => void) | undefined;
  /**
   * Projects to read by their own page when the family list does not show them
   * (a resume): the list can be empty or paginate.
   */
  include?: readonly { family: QueueFamily; slug: string; name: string }[] | undefined;
  /** Told about a project page that could not be read: its missing targets do not mean "no pending rows". */
  onUnread?: ((project: string) => void) | undefined;
  /** The run's 429 policy; a scan of its own makes one when absent. */
  guard?: RateLimitGuard | undefined;
  /** Wait before the one retry of a rate-limited request, when no guard is given. */
  cooldownMs?: number | undefined;
}

/**
 * Scans translate.wordpress.org for all plugins and themes with pending/waiting queues.
 */
export async function scanQueueTargets(options: ScanOptions): Promise<QueueTarget[]> {
  const families: QueueFamily[] =
    options.family === 'plugin' || options.family === 'theme' || options.family === 'patterns'
      ? [options.family]
      : ['plugin', 'theme', 'patterns'];

  const allTargets: QueueTarget[] = [];
  const guard =
    options.guard ??
    createRateLimitGuard({
      signal: options.signal,
      cooldownMs: options.cooldownMs,
      onWait: (text) => options.onLog?.('warn', text),
    });
  // A 429 is raised, not returned: it is waited out, never a reason to drop a project.
  const get = (url: string, init: RequestInit, what: string): Promise<Response> =>
    guard(what, async () => {
      const response = await wporgFetch(url, init);
      if (response.status === 429) throw new RateLimited(url, 1);
      return response;
    });

  for (const family of families) {
    if (options.signal?.aborted) break;

    const listUrl = resolveWporgUrl(`/locale/tr/default/${FAMILY_SEGMENT[family]}/?filter=strings-waiting-and-fuzzy`);
    if (!listUrl) throw new Error(`${family} bekleme listesi adresi translate.wordpress.org üzerinde değil.`);
    const listInit: RequestInit = {
      headers: {
        Cookie: options.cookie.trim(),
        'User-Agent': DEFAULT_USER_AGENT,
      },
    };
    if (options.signal) listInit.signal = options.signal;
    const res = await get(listUrl, listInit, `${family} bekleme listesi`);

    if (!res.ok) {
      throw new Error(`WordPress.org ${family} bekleme listesi alınamadı (HTTP ${res.status}).`);
    }

    const html = await res.text();
    const projects = parseWaitingProjects(html, family, (href) =>
      options.onLog?.('warn', `Liste bağlantısı atlandı: translate.wordpress.org dışında bir adres (${href}).`, {
        href,
        family,
      }),
    );
    if (projects.length === 0) {
      // An empty queue and a changed page look the same from here; the owner is
      // the one who can tell, so it is a warning, not a quiet info line.
      options.onLog?.(
        'warn',
        `${family} bekleme listesinde hiç proje ayrıştırılamadı. Kuyruk boş olabilir ya da GlotPress arayüz şablonu değişmiş olabilir.`,
        { listUrl },
      );
    }

    const listed = new Set(projects.map((p) => p.slug));
    for (const { slug, name } of (options.include ?? []).filter((p) => p.family === family && !listed.has(p.slug))) {
      const url = PROJECT_KEY_PATTERN.test(projectKey(family, slug))
        ? resolveWporgUrl(`/locale/tr/default/${FAMILY_SEGMENT[family]}/${slug}/`)
        : null;
      if (url) projects.push({ family, slug, name, waitingCount: 0, url });
      else options.onUnread?.(projectKey(family, slug));
    }

    for (const proj of projects) {
      if (options.signal?.aborted) break;
      if (options.only && !options.only.has(projectKey(family, proj.slug))) continue;

      // Fetch detail page for subprojects
      const projInit: RequestInit = {
        headers: {
          Cookie: options.cookie.trim(),
          'User-Agent': DEFAULT_USER_AGENT,
        },
      };
      if (options.signal) projInit.signal = options.signal;
      const projRes = await get(proj.url, projInit, proj.slug);

      if (!projRes.ok) {
        // 5xx would otherwise drop the project without a trace.
        options.onLog?.(
          'warn',
          `Proje atlandı: ${proj.slug} sayfası açılamadı (HTTP ${projRes.status}).`,
          { url: proj.url, status: projRes.status },
        );
        // A project that is gone has nothing pending; any other failure tells nothing.
        if (projRes.status !== 404 && projRes.status !== 410) options.onUnread?.(projectKey(family, proj.slug));
        continue;
      }
      const projHtml = await projRes.text();
      if (!hasStatsTable(projHtml, family)) {
        options.onLog?.('warn', `Proje atlandı: ${proj.slug} sayfasında istatistik tablosu okunamadı.`, { url: proj.url });
        options.onUnread?.(projectKey(family, proj.slug));
        continue;
      }
      const targets = parseSubProjectTargets(projHtml, family, proj.slug, proj.name, proj.url);
      allTargets.push(...targets);
    }
  }

  return allTargets;
}

/** One row of the preview: a project with its waiting and fuzzy counts side by side. */
export interface ProjectPreview {
  family: QueueFamily;
  slug: string;
  name: string;
  /** `wp-plugins/slug`: what a start request's `targets` carries. */
  projectPath: string;
  /** The project's page on translate.wordpress.org. */
  url: string;
  waiting: number;
  fuzzy: number;
}

export interface PreviewTotals {
  projects: number;
  waiting: number;
  fuzzy: number;
}

/** Folds the per-queue targets into one row per project, plus the grand totals. */
export function summarizeProjects(targets: readonly QueueTarget[]): { projects: ProjectPreview[]; totals: PreviewTotals } {
  const byKey = new Map<string, ProjectPreview>();
  for (const target of targets) {
    const key = projectKey(target.family, target.slug);
    let row = byKey.get(key);
    if (!row) {
      row = {
        family: target.family,
        slug: target.slug,
        name: target.name,
        projectPath: key,
        url: target.projectUrl ?? `https://translate.wordpress.org/locale/tr/default/${key}/`,
        waiting: 0,
        fuzzy: 0,
      };
      byKey.set(key, row);
    }
    row[target.status] += target.count;
  }
  const projects = [...byKey.values()];
  return {
    projects,
    totals: {
      projects: projects.length,
      waiting: projects.reduce((n, p) => n + p.waiting, 0),
      fuzzy: projects.reduce((n, p) => n + p.fuzzy, 0),
    },
  };
}

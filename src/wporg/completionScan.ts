import * as cheerio from 'cheerio';
import { RateLimited } from './fetch.ts';
import { resolveWporgUrl } from './reviewer.ts';
import { decodeHtml, FAMILY_SEGMENT } from './scanner.ts';

/** The families the completer works on (owner decision: plugins and themes). */
export type CompletionFamily = 'plugin' | 'theme';

/**
 * What a scan can be asked for. `all` is both locale lists and nothing else; the
 * `top-*` scopes read the locale's stats pages of the most installed projects.
 */
export const COMPLETION_SCOPES = ['all', 'plugin', 'theme', 'top-plugin', 'top-theme'] as const;
export type CompletionScope = (typeof COMPLETION_SCOPES)[number];
type PopularScope = 'top-plugin' | 'top-theme';

const isPopular = (scope: CompletionScope): scope is PopularScope => scope === 'top-plugin' || scope === 'top-theme';

/** The family a scope reads first (`all` starts with the plugins). */
export const scopeFamily = (scope: CompletionScope): CompletionFamily =>
  scope === 'theme' || scope === 'top-theme' ? 'theme' : 'plugin';

/** How many list pages per family a scan of this scope reads at most; a stats page is not paged. */
export const scopePages = (scope: CompletionScope): number => (isPopular(scope) ? 1 : MAX_LIST_PAGES);

/** Minimum coverage: translated + waiting + fuzzy must reach this percentage. */
export const MIN_PERCENT = 50;
/** List pages read per family (owner decision, fixed). */
export const MAX_LIST_PAGES = 10;

const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The only project keys a completion request may name. */
export const COMPLETION_KEY_PATTERN = /^(wp-plugins|wp-themes)\/[A-Za-z0-9._-]+$/;

/** One card of the locale list (or one row of a stats page), as the page shows it. */
export interface ListedProject {
  family: CompletionFamily;
  slug: string;
  name: string;
  /**
   * The whole project's percent (all sub-projects together), as the card prints it.
   * From a stats page: the row's translated share (code sub-project only for a plugin).
   */
  percent: number;
  /** Strings still untranslated; for a listed plugin, on its qualifying side only (see `measuredOn`). */
  remaining: number;
  /** Waiting plus fuzzy submissions; for a listed plugin, on its qualifying side only. */
  waiting: number;
  /**
   * Coverage after counting waiting/fuzzy submissions as translatable work. Read from
   * the card (all sub-projects together); for plugins the scan replaces it with the
   * percentage of the sub-project that put the plugin in scope (`measurePlugin`).
   */
  effectivePercent: number;
}

/** A listed project as the screen offers it. */
export interface CompletionCard extends ListedProject {
  /** `wp-plugins/slug`: what a start request's `targets` carries. */
  projectPath: string;
  /** The project's locale page on translate.wordpress.org. */
  url: string;
  selectable: boolean;
  /** Why the card cannot be ticked. */
  reason?: string | undefined;
  /**
   * Plugins only: the side that put the plugin in scope. `effectivePercent` was
   * measured on it, and a run completes that sub-project and its readme only.
   */
  measuredOn?: CompletionSide | undefined;
  /**
   * Plugins only: the locale page's table lagged behind the list card, so the run
   * must decide the side's sub-projects from their untranslated exports.
   */
  readExports?: boolean | undefined;
}

export const WAITING_REASON = 'bekleyen öneri var';

function parseCount(text?: string | null): number {
  if (!text) return 0;
  const digits = text.replace(/[^\d]/g, '');
  return digits ? parseInt(digits, 10) : 0;
}

/** `99%` → 99, `99.5 %` → 99.5; anything else is not a percentage. */
function parsePercent(text: string): number | null {
  const match = /(\d+(?:[.,]\d+)?)\s*%/.exec(text);
  return match ? Number(match[1]!.replace(',', '.')) : null;
}

/**
 * The cards of one locale list page (`/locale/tr/default/wp-plugins/?filter=percent-completed`).
 * Pure: no cutoff is applied here. A card that cannot be read, or whose link leaves
 * translate.wordpress.org, is reported through `onSkipped` and left out.
 */
export function parseCompletionList(
  html: string,
  family: CompletionFamily,
  onSkipped?: (what: string) => void,
): ListedProject[] {
  const $ = cheerio.load(html);
  const segment = FAMILY_SEGMENT[family];
  const cards: ListedProject[] = [];

  $('div.project').each((_, el) => {
    const $card = $(el);
    const $link = $card.find('.project-name a').first();
    const href = $link.attr('href') ?? '';
    const resolved = resolveWporgUrl(href);
    if (!resolved) {
      onSkipped?.(`Listedeki bağlantı translate.wordpress.org dışında: ${href}`);
      return;
    }
    const match = new RegExp(`^/locale/tr/default/${segment}/([^/?#]+)/?$`).exec(new URL(resolved).pathname);
    const slug = match?.[1] ?? '';
    if (!slug || !SLUG_PATTERN.test(slug)) {
      onSkipped?.(`Listedeki bağlantı bir ${segment} projesi değil: ${href}`);
      return;
    }

    const shown = $card.find('.project-status-progress .project-status-value').first().text();
    const classPercent = /\bpercent-(\d+)\b/.exec($card.attr('class') ?? '');
    const percent = parsePercent(shown) ?? (classPercent ? Number(classPercent[1]) : null);
    if (percent === null) {
      onSkipped?.(`${slug}: yüzde okunamadı.`);
      return;
    }

    const waiting = parseCount($card.find('.project-status-waiting .project-status-value').first().text());
    const remaining = parseCount($card.find('.project-status-remaining .project-status-value').first().text());
    // The list exposes the current percentage, but not the current count. The
    // card's "remaining" is everything without a current translation, waiting and
    // fuzzy included, so the percentage is current / (current + remaining):
    // recover the count from it. The result is used for the themes' 50% scope
    // boundary and sorting; plugins are measured on their sub-projects instead.
    const current = percent >= 100 ? Number.MAX_SAFE_INTEGER : Math.round((remaining * percent) / Math.max(1, 100 - percent));
    const effectiveTotal = current + remaining;
    const effectivePercent = effectiveTotal === 0 ? 100 : (100 * (current + Math.min(waiting, remaining))) / effectiveTotal;

    cards.push({
      family,
      slug,
      name: decodeHtml($link.text().trim()) || slug,
      percent,
      remaining,
      waiting,
      effectivePercent,
    });
  });

  return cards;
}

/**
 * The rows of a popular-projects stats page (`/locale/tr/default/stats/plugins/`),
 * in the page's own order: active installations, descending. Percentages come
 * from the counts (the printed one can exceed 100). A plugin row counts its code
 * sub-project only (stable, or dev without a stable), never the readmes; a theme
 * row is the whole project. A row that cannot be read, or whose link leaves
 * translate.wordpress.org, is reported through `onSkipped` and left out.
 */
export function parseStatsList(
  html: string,
  family: CompletionFamily,
  onSkipped?: (what: string) => void,
): ListedProject[] {
  const $ = cheerio.load(html);
  const segment = FAMILY_SEGMENT[family];
  const rows: ListedProject[] = [];

  $('table#stats-table tbody tr').each((_, el) => {
    const $row = $(el);
    const $link = $row.find('th a').first();
    const href = $link.attr('href') ?? '';
    const resolved = resolveWporgUrl(href);
    if (!resolved) {
      onSkipped?.(`Listedeki bağlantı translate.wordpress.org dışında: ${href}`);
      return;
    }
    const match = new RegExp(`^/projects/${segment}/([^/?#]+)/?$`).exec(new URL(resolved).pathname);
    const slug = match?.[1] ?? '';
    if (!slug || !SLUG_PATTERN.test(slug)) {
      onSkipped?.(`Listedeki bağlantı bir ${segment} projesi değil: ${href}`);
      return;
    }

    // A missing count must not read as zero: that would turn a markup change into "no work".
    const count = (column: string): number | null => {
      const value = $row.find(`td[data-column-title="${column}"]`).attr('data-sort-value') ?? '';
      return /^\d+$/.test(value) ? Number(value) : null;
    };
    const translated = count('Translated');
    const untranslated = count('Untranslated');
    const fuzzy = count('Fuzzy');
    const waiting = count('Waiting');
    if (translated === null || untranslated === null || fuzzy === null || waiting === null) {
      onSkipped?.(`${slug}: sayılar okunamadı.`);
      return;
    }

    const total = translated + untranslated + fuzzy + waiting;
    rows.push({
      family,
      slug,
      name: decodeHtml($link.text().trim()) || slug,
      percent: total === 0 ? 100 : Math.floor((100 * translated) / total),
      remaining: untranslated + fuzzy + waiting,
      waiting: fuzzy + waiting,
      effectivePercent: total === 0 ? 100 : (100 * (total - untranslated)) / total,
    });
  });

  return rows;
}

/** The four sub-projects a plugin can have. */
export type SubProjectKind = 'dev' | 'stable' | 'dev-readme' | 'stable-readme';
const KINDS: readonly string[] = ['dev', 'stable', 'dev-readme', 'stable-readme'];

/** The half of a plugin that is completed: its code sub-project and that one's readme. */
export type CompletionSide = 'stable' | 'dev';

export interface SubProjectStat {
  kind: SubProjectKind;
  translated: number;
  fuzzy: number;
  untranslated: number;
  waiting: number;
}

/**
 * The sub-project rows of a plugin's locale page (`table.locale-sub-projects`).
 * The `sub-project-status percent-N` class is not read: it is identical on every row.
 */
export function parseSubProjects(html: string, slug: string): SubProjectStat[] {
  const $ = cheerio.load(html);
  const rows: SubProjectStat[] = [];

  $('table.locale-sub-projects tr').each((_, el) => {
    const $row = $(el);
    const href = $row.find('td.set-name a').first().attr('href') ?? '';
    const resolved = resolveWporgUrl(href);
    if (!resolved) return;
    const match = /^\/projects\/wp-plugins\/([^/]+)\/([^/]+)\/tr\/default\/?$/.exec(new URL(resolved).pathname);
    if (!match || match[1] !== slug || !KINDS.includes(match[2]!)) return;
    const cell = (name: string): number => parseCount($row.find(`td.stats.${name}`).first().text());
    rows.push({
      kind: match[2] as SubProjectKind,
      translated: cell('translated'),
      fuzzy: cell('fuzzy'),
      untranslated: cell('untranslated'),
      waiting: cell('waiting'),
    });
  });

  return rows;
}

/**
 * Whether a plugin is in scope: its `stable` sub-project's translated + waiting +
 * fuzzy share reaches `minPercent`, or else its `dev` one does. Readme
 * sub-projects do not count. A missing or empty sub-project does not pass, so
 * with a threshold of 0 it is `stable` whenever that holds any strings.
 */
export function measurePlugin(
  subs: readonly SubProjectStat[],
  minPercent: number = MIN_PERCENT,
): { kind: CompletionSide; percent: number } | null {
  for (const kind of ['stable', 'dev'] as const) {
    const sub = subs.find((s) => s.kind === kind);
    if (!sub) continue;
    const covered = sub.translated + sub.waiting + sub.fuzzy;
    const total = covered + sub.untranslated;
    if (total === 0) continue;
    const percent = (100 * covered) / total;
    if (percent >= minPercent) return { kind, percent };
  }
  return null;
}

/** The sub-projects of one side, code before readme. The other side is never touched. */
export function chooseSubProjects(subs: readonly SubProjectStat[], side: CompletionSide): SubProjectStat[] {
  const byKind = new Map(subs.map((s) => [s.kind, s]));
  return [byKind.get(side), byKind.get(`${side}-readme`)].filter((s): s is SubProjectStat => s !== undefined);
}

/** Strings of these rows that are not translated yet, pending submissions included. */
const openStrings = (subs: readonly SubProjectStat[]): number =>
  subs.reduce((total, s) => total + s.untranslated + s.waiting + s.fuzzy, 0);

/** What a scope asks of a plugin's sub-project table. */
interface SideRule {
  minPercent: number;
  /** Whether an all-zero row of the table may be hiding work (see `narrowToSide`). */
  mayLag: (card: CompletionCard, subs: readonly SubProjectStat[]) => boolean;
}

/**
 * The list card counts untranslated, waiting and fuzzy over all four rows, so a
 * card counting more than the table does has a lagging row.
 */
const LIST_RULE: SideRule = { minPercent: MIN_PERCENT, mayLag: (card, subs) => card.remaining > openStrings(subs) };

/**
 * No threshold (owner decision). A stats row counts the code sub-project only, so
 * it cannot tell whether the table lags: any all-zero row may be one that does.
 */
const POPULAR_RULE: SideRule = { minPercent: 0, mayLag: () => true };

/**
 * A plugin card narrowed to its qualifying side, or null when the plugin is not
 * listed: neither side reaches the threshold, or the qualifying one has no work.
 *
 * The table can lag behind the list (a readme row printing all zeros while its
 * export holds strings). When `rule.mayLag` allows that, a plugin with an
 * all-zero row on its own side stays listed, and the run reads the exports.
 */
function narrowToSide(card: CompletionCard, subs: readonly SubProjectStat[], rule: SideRule): CompletionCard | null {
  const measured = measurePlugin(subs, rule.minPercent);
  if (!measured) return null;
  const side = chooseSubProjects(subs, measured.kind);
  const remaining = side.reduce((total, s) => total + s.untranslated, 0);
  const waiting = side.reduce((total, s) => total + s.waiting + s.fuzzy, 0);
  const readExports =
    rule.mayLag(card, subs) &&
    side.some((s) => s.translated + s.fuzzy + s.untranslated + s.waiting === 0);
  if (remaining + waiting === 0 && !readExports) return null;
  return {
    ...card,
    remaining,
    waiting,
    effectivePercent: measured.percent,
    measuredOn: measured.kind,
    ...(readExports ? { readExports } : {}),
  };
}

export interface CompletionScanProgress {
  /** The family whose list is being read. */
  family: CompletionFamily;
  /** The list page of that family, 1..MAX_LIST_PAGES. */
  page: number;
  /** Plugin locale pages read so far. */
  checked: number;
  /** Projects taken into the list so far. */
  found: number;
  /** Plugin locale pages there are to read, where that is known up front (`top-plugin`). */
  total?: number | undefined;
}

export interface CompletionScanOptions {
  family: CompletionScope;
  signal?: AbortSignal | undefined;
  /** Pause between requests; the site answers 429 after a quick burst. */
  pauseMs?: number | undefined;
  /** First wait after a 429; it doubles. */
  backoffMs?: number | undefined;
  onLog?: ((level: 'info' | 'warn', text: string) => void) | undefined;
  onProgress?: ((progress: CompletionScanProgress) => void) | undefined;
}

export const DEFAULT_REQUEST_PAUSE_MS = 1000;
/** Attempts per page: with the 8 s first wait that rides out the roughly 60 s the site asked for. */
export const FETCH_ATTEMPTS = 5;
export const DEFAULT_BACKOFF_MS = 8_000;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const MAX_REDIRECTS = 5;
/** A request that has not answered by then fails, so a stalled page cannot hold a scan or a run open. */
const REQUEST_TIMEOUT_MS = 60_000;
/** The longest a `Retry-After` is honoured; a server (or a tampered answer) cannot park a run for longer. */
export const MAX_RETRY_AFTER_MS = 120_000;

/**
 * A public translate.wordpress.org page, fetched WITHOUT the session cookie, with
 * a pause on 429 (doubling, `Retry-After` honoured up to MAX_RETRY_AFTER_MS).
 * Off-origin addresses are refused, and a redirect is followed only when its
 * target is on translate.wordpress.org too (bounded hops).
 */
export async function fetchPublicPage(
  url: string,
  options: { signal?: AbortSignal | undefined; backoffMs?: number | undefined },
): Promise<string> {
  const first = resolveWporgUrl(url);
  if (!first) throw new Error(`Adres translate.wordpress.org dışında: ${url}`);
  let wait = options.backoffMs ?? DEFAULT_BACKOFF_MS;

  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    let target = first;
    let response: Response;
    for (let hops = 0; ; hops += 1) {
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      response = await fetch(target, {
        redirect: 'manual',
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      const next = location ? resolveWporgUrl(location, target) : null;
      if (!next) throw new Error(`Yönlendirme translate.wordpress.org dışına çıkıyor, izlenmedi: ${location ?? '(adres yok)'}`);
      if (hops >= MAX_REDIRECTS) throw new Error(`Çok fazla yönlendirme: ${first}`);
      target = next;
    }

    if (response.ok) return response.text();
    if (response.status === 429) {
      if (attempt === FETCH_ATTEMPTS) throw new RateLimited(first, FETCH_ATTEMPTS);
      const seconds = Number(response.headers.get('retry-after'));
      const asked = Number.isFinite(seconds) && seconds >= 0 && response.headers.get('retry-after') !== null ? seconds * 1000 : undefined;
      await sleep(Math.min(asked ?? wait, MAX_RETRY_AFTER_MS), options.signal);
      wait *= 2;
      continue;
    }
    throw new Error(`${response.status} ${response.statusText} for ${target}`);
  }
  throw new RateLimited(first, FETCH_ATTEMPTS);
}

export const listUrl = (family: CompletionFamily, page: number): string =>
  `https://translate.wordpress.org/locale/tr/default/${FAMILY_SEGMENT[family]}/?s=&page=${page}&filter=percent-completed`;

export const localePageUrl = (family: CompletionFamily, slug: string): string =>
  `https://translate.wordpress.org/locale/tr/default/${FAMILY_SEGMENT[family]}/${slug}/`;

export const statsUrl = (family: CompletionFamily): string =>
  `https://translate.wordpress.org/locale/tr/default/stats/${family === 'plugin' ? 'plugins' : 'themes'}/`;

const toCard = (listed: ListedProject): CompletionCard => ({
  ...listed,
  projectPath: `${FAMILY_SEGMENT[listed.family]}/${listed.slug}`,
  url: localePageUrl(listed.family, listed.slug),
  selectable: true,
});

/** Reads one plugin's locale page and applies the scope's rule to it; null when it is not listed. */
async function scanPlugin(card: CompletionCard, rule: SideRule, options: CompletionScanOptions): Promise<CompletionCard | null> {
  await sleep(options.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS, options.signal);
  // `sleep` does not look at the signal when there is no pause.
  options.signal?.throwIfAborted();
  const html = await fetchPublicPage(card.url, { signal: options.signal, backoffMs: options.backoffMs });
  const subs = parseSubProjects(html, card.slug);
  if (subs.length === 0) {
    options.onLog?.('warn', `${card.slug}: alt proje tablosu okunamadı, proje listeye alınmadı.`);
    return null;
  }
  return narrowToSide(card, subs, rule);
}

/**
 * The popular projects of one family, in the stats page's order. No threshold:
 * every project with work is listed (owner decision). A theme is decided by its
 * row alone. A plugin row leaves the readmes out, so every plugin costs one
 * request for its locale page, whatever its row shows.
 */
async function scanPopular(options: CompletionScanOptions, scope: PopularScope): Promise<CompletionCard[]> {
  const family = scopeFamily(scope);
  const found: CompletionCard[] = [];
  let checked = 0;
  options.onProgress?.({ family, page: 1, checked, found: 0 });

  const html = await fetchPublicPage(statsUrl(family), { signal: options.signal, backoffMs: options.backoffMs });
  const rows = parseStatsList(html, family, (what) => options.onLog?.('warn', what));
  // An empty list would look like "nothing to do" when the page's markup has changed.
  if (rows.length === 0) {
    throw new Error('İstatistik sayfasında hiç proje okunamadı; translate.wordpress.org sayfa yapısı değişmiş olabilir.');
  }
  if (family === 'theme') return rows.filter((row) => row.remaining > 0).map(toCard);
  options.onProgress?.({ family, page: 1, checked, found: 0, total: rows.length });

  for (const row of rows) {
    const narrowed = await scanPlugin(toCard(row), POPULAR_RULE, options);
    checked += 1;
    if (narrowed) found.push(narrowed);
    options.onProgress?.({ family, page: 1, checked, found: found.length, total: rows.length });
  }
  return found;
}

/**
 * The `top-*` scopes are read by `scanPopular`. Otherwise:
 * reads list pages 1..MAX_LIST_PAGES per family. Cards with no remaining or
 * pending work are left out. A theme is in scope when the card's current plus
 * waiting/fuzzy coverage is at least MIN_PERCENT. A plugin is decided by its
 * stable or dev sub-project (`measurePlugin`), so each plugin card with work
 * costs one more request for its locale page; the card's percentage plays no
 * part, and its counts become those of the qualifying side (`narrowToSide`).
 * Waiting/fuzzy submissions are selectable too: the completion worker evaluates
 * them before publishing. A project the live list shows twice is taken once.
 */
export async function scanCompletionCandidates(options: CompletionScanOptions): Promise<CompletionCard[]> {
  if (isPopular(options.family)) return scanPopular(options, options.family);
  const families: CompletionFamily[] = options.family === 'all' ? ['plugin', 'theme'] : [options.family];
  const pauseMs = options.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS;
  const found: CompletionCard[] = [];
  let first = true;
  /** The live list can shift between pages, showing a card again. */
  const seen = new Set<string>();
  let checked = 0;

  for (const family of families) {
    for (let page = 1; page <= MAX_LIST_PAGES; page += 1) {
      if (!first) await sleep(pauseMs, options.signal);
      first = false;
      options.onProgress?.({ family, page, checked, found: found.length });

      const html = await fetchPublicPage(listUrl(family, page), {
        signal: options.signal,
        backoffMs: options.backoffMs,
      });
      const cards = parseCompletionList(html, family, (what) => options.onLog?.('warn', what));
      if (cards.length === 0) break;

      for (const card of cards) {
        const listed = toCard(card);
        if (seen.has(listed.projectPath)) continue;
        seen.add(listed.projectPath);
        if (card.remaining === 0 && card.waiting === 0) continue;

        if (family === 'theme') {
          if (card.effectivePercent >= MIN_PERCENT) found.push(listed);
          continue;
        }

        const narrowed = await scanPlugin(listed, LIST_RULE, options);
        checked += 1;
        if (narrowed) found.push(narrowed);
        options.onProgress?.({ family, page, checked, found: found.length });
      }
    }
  }

  // Closest to 100% first; the site already sorts each family, this merges them.
  return found
    .map((card, index) => ({ card, index }))
    .sort((a, b) => b.card.effectivePercent - a.card.effectivePercent || a.card.remaining - b.card.remaining || a.index - b.index)
    .map(({ card }) => card);
}

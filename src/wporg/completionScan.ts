import * as cheerio from 'cheerio';
import { RateLimited } from './fetch.ts';
import { resolveWporgUrl } from './reviewer.ts';
import { decodeHtml, FAMILY_SEGMENT } from './scanner.ts';

/** The families the completer works on (owner decision: plugins and themes). */
export type CompletionFamily = 'plugin' | 'theme';

/** Minimum coverage: translated + waiting + fuzzy must reach this percentage. */
export const MIN_PERCENT = 50;
/** List pages read per family (owner decision, fixed). */
export const MAX_LIST_PAGES = 10;

const SLUG_PATTERN = /^[A-Za-z0-9._-]+$/;

/** The only project keys a completion request may name. */
export const COMPLETION_KEY_PATTERN = /^(wp-plugins|wp-themes)\/[A-Za-z0-9._-]+$/;

/** One card of the locale list, as the page shows it. */
export interface ListedProject {
  family: CompletionFamily;
  slug: string;
  name: string;
  /** The whole project's percent (all sub-projects together), as the card prints it. */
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
 * fuzzy share reaches MIN_PERCENT, or else its `dev` one does. Readme
 * sub-projects do not count. A missing or empty sub-project does not pass.
 */
export function measurePlugin(subs: readonly SubProjectStat[]): { kind: CompletionSide; percent: number } | null {
  for (const kind of ['stable', 'dev'] as const) {
    const sub = subs.find((s) => s.kind === kind);
    if (!sub) continue;
    const covered = sub.translated + sub.waiting + sub.fuzzy;
    const total = covered + sub.untranslated;
    if (total === 0) continue;
    const percent = (100 * covered) / total;
    if (percent >= MIN_PERCENT) return { kind, percent };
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

/**
 * A plugin card narrowed to its qualifying side, or null when the plugin is not
 * listed: neither side reaches the threshold, or the qualifying one has no work.
 *
 * The table can lag behind the list card (a readme row printing all zeros while
 * its export holds strings). The card counts untranslated, waiting and fuzzy over
 * all four rows, so a card counting more than the table does has a lagging row;
 * the plugin then stays listed when that row may be on its own side.
 */
function narrowToSide(card: CompletionCard, subs: readonly SubProjectStat[]): CompletionCard | null {
  const measured = measurePlugin(subs);
  if (!measured) return null;
  const side = chooseSubProjects(subs, measured.kind);
  const remaining = side.reduce((total, s) => total + s.untranslated, 0);
  const waiting = side.reduce((total, s) => total + s.waiting + s.fuzzy, 0);
  const readExports =
    card.remaining > openStrings(subs) &&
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
}

export interface CompletionScanOptions {
  family: CompletionFamily | 'all';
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

/**
 * Reads list pages 1..MAX_LIST_PAGES per family. Cards with no remaining or
 * pending work are left out. A theme is in scope when the card's current plus
 * waiting/fuzzy coverage is at least MIN_PERCENT. A plugin is decided by its
 * stable or dev sub-project (`measurePlugin`), so each plugin card with work
 * costs one more request for its locale page; the card's percentage plays no
 * part, and its counts become those of the qualifying side (`narrowToSide`).
 * Waiting/fuzzy submissions are selectable too: the completion worker evaluates
 * them before publishing. A project the live list shows twice is taken once.
 */
export async function scanCompletionCandidates(options: CompletionScanOptions): Promise<CompletionCard[]> {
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
        const projectPath = `${FAMILY_SEGMENT[family]}/${card.slug}`;
        if (seen.has(projectPath)) continue;
        seen.add(projectPath);
        if (card.remaining === 0 && card.waiting === 0) continue;
        const listed: CompletionCard = {
          ...card,
          projectPath,
          url: localePageUrl(family, card.slug),
          selectable: true,
        };

        if (family === 'theme') {
          if (card.effectivePercent >= MIN_PERCENT) found.push(listed);
          continue;
        }

        await sleep(pauseMs, options.signal);
        // `sleep` does not look at the signal when there is no pause.
        options.signal?.throwIfAborted();
        const pluginPage = await fetchPublicPage(listed.url, {
          signal: options.signal,
          backoffMs: options.backoffMs,
        });
        const subs = parseSubProjects(pluginPage, card.slug);
        checked += 1;
        if (subs.length === 0) {
          options.onLog?.('warn', `${card.slug}: alt proje tablosu okunamadı, proje listeye alınmadı.`);
        } else {
          const narrowed = narrowToSide(listed, subs);
          if (narrowed) found.push(narrowed);
        }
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

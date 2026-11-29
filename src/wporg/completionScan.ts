import * as cheerio from 'cheerio';
import { RateLimited } from './fetch.ts';
import { resolveWporgUrl } from './reviewer.ts';
import { decodeHtml, FAMILY_SEGMENT } from './scanner.ts';

/** The families the completer works on (owner decision: plugins and themes). */
export type CompletionFamily = 'plugin' | 'theme';

/** A card below this percentage ends the read of its family (owner decision, fixed). */
export const MIN_PERCENT = 50;
/** List pages read per family (owner decision, fixed). */
export const MAX_LIST_PAGES = 5;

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
  /** Strings still untranslated. */
  remaining: number;
  /** Waiting plus fuzzy submissions. */
  waiting: number;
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

    cards.push({
      family,
      slug,
      name: decodeHtml($link.text().trim()) || slug,
      percent,
      remaining: parseCount($card.find('.project-status-remaining .project-status-value').first().text()),
      waiting: parseCount($card.find('.project-status-waiting .project-status-value').first().text()),
    });
  });

  return cards;
}

/** The four sub-projects a plugin can have. */
export type SubProjectKind = 'dev' | 'stable' | 'dev-readme' | 'stable-readme';
const KINDS: readonly string[] = ['dev', 'stable', 'dev-readme', 'stable-readme'];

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
 * Which sub-projects are worked on (owner decision): the code is `dev` when it
 * exists, else `stable`; the readme is `dev-readme` when it exists, else
 * `stable-readme`. Code first.
 */
export function chooseSubProjects(subs: readonly SubProjectStat[]): SubProjectStat[] {
  const byKind = new Map(subs.map((s) => [s.kind, s]));
  const chosen = [byKind.get('dev') ?? byKind.get('stable'), byKind.get('dev-readme') ?? byKind.get('stable-readme')];
  return chosen.filter((s): s is SubProjectStat => s !== undefined);
}

export interface CompletionScanOptions {
  family: CompletionFamily | 'all';
  signal?: AbortSignal | undefined;
  /** Pause between requests; the site answers 429 after a quick burst. */
  pauseMs?: number | undefined;
  /** First wait after a 429; it doubles. */
  backoffMs?: number | undefined;
  onLog?: ((level: 'info' | 'warn', text: string) => void) | undefined;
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
      response = await fetch(target, { redirect: 'manual', ...(options.signal ? { signal: options.signal } : {}) });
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
 * Reads list pages 1..MAX_LIST_PAGES per family, sorted by percent descending,
 * and stops a family at the first card below MIN_PERCENT. Cards at 100% (or with
 * nothing remaining) are left out. A card with a waiting/fuzzy submission is kept
 * but not selectable (owner decision: those are reviewed on the queue screen).
 */
export async function scanCompletionCandidates(options: CompletionScanOptions): Promise<CompletionCard[]> {
  const families: CompletionFamily[] = options.family === 'all' ? ['plugin', 'theme'] : [options.family];
  const pauseMs = options.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS;
  const found: CompletionCard[] = [];
  let first = true;

  for (const family of families) {
    let belowThreshold = false;
    for (let page = 1; page <= MAX_LIST_PAGES && !belowThreshold; page += 1) {
      if (!first) await sleep(pauseMs, options.signal);
      first = false;

      const html = await fetchPublicPage(listUrl(family, page), {
        signal: options.signal,
        backoffMs: options.backoffMs,
      });
      const cards = parseCompletionList(html, family, (what) => options.onLog?.('warn', what));
      if (cards.length === 0) break;

      for (const card of cards) {
        if (card.percent < MIN_PERCENT) {
          belowThreshold = true;
          break;
        }
        if (card.percent >= 100 || card.remaining === 0) continue;
        const waiting = card.waiting > 0;
        found.push({
          ...card,
          projectPath: `${FAMILY_SEGMENT[family]}/${card.slug}`,
          url: localePageUrl(family, card.slug),
          selectable: !waiting,
          ...(waiting ? { reason: WAITING_REASON } : {}),
        });
      }
    }
  }

  // Closest to 100% first; the site already sorts each family, this merges them.
  return found
    .map((card, index) => ({ card, index }))
    .sort((a, b) => b.card.percent - a.card.percent || a.card.remaining - b.card.remaining || a.index - b.index)
    .map(({ card }) => card);
}

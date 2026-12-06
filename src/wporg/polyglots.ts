import * as cheerio from 'cheerio';
import type { Db } from '../db/open.ts';
import { getAppSetting, setAppSetting } from '../db/appSettings.ts';
import { logMessage } from '../db/logs.ts';
import { MAX_RETRY_AFTER_MS, sleep } from './completionScan.ts';
import { RateLimited } from './fetch.ts';
import { decodeHtml } from './scanner.ts';

export const MAKE_WPORG_ORIGIN = 'https://make.wordpress.org';
export const POLYGLOTS_BASE = 'https://make.wordpress.org/polyglots';
export const DEFAULT_TR_TAG_ID = 389;
export const MAX_POLYGLOTS_ITEMS = 10;
export const LAST_SCAN_SETTING = 'polyglots_last_scan_at';
export const TR_TAG_SETTING = 'polyglots_tr_tag_id';
export const NOTE_SETTING = 'polyglots_reply_note';

const MAX_REDIRECTS = 5;
const FETCH_ATTEMPTS = 4;
const DEFAULT_PAUSE_MS = 200;
const DEFAULT_BACKOFF_MS = 5_000;
const MAX_LIST_PAGES = 5;
const SCAN_OVERLAP_MS = 60_000;
const USER_AGENT = 'wp-translator/1.0 (+https://github.com/turker/wp-translator)';

export type PolyglotsStatus = 'open' | 'resolved';

export interface PolyglotsRequestEntry {
  id: number;
  wpPostId: number;
  title: string;
  url: string;
  publishedAt: string;
  modifiedAt: string;
  author: string;
  status: PolyglotsStatus;
  contentText: string;
  fetchedAt: string;
}

export interface PolyglotsListResult {
  entries: PolyglotsRequestEntry[];
  lastScanAt: string | null;
  note: string;
}

export interface PolyglotsScanResult extends PolyglotsListResult {
  scanned: {
    newFound: number;
    recheckedOpen: number;
    updated: number;
  };
}

export interface PolyglotsScanOptions {
  fetchFn?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
  now?: Date | undefined;
  pauseMs?: number | undefined;
  backoffMs?: number | undefined;
}

export const LIST_POLYGLOTS_SQL = `
  SELECT id, wp_post_id, title, url, published_at, modified_at, author, status, content_text, fetched_at
    FROM polyglots_requests
   WHERE published_at >= ?
   ORDER BY published_at DESC, wp_post_id DESC
   LIMIT ?
`;

export const OPEN_POLYGLOTS_SQL = `
  SELECT wp_post_id, url, published_at
    FROM polyglots_requests
   WHERE status = 'open' AND published_at >= ?
   ORDER BY published_at DESC
   LIMIT ?
`;

/** Ensures URLs stay strictly on `https://make.wordpress.org` without credentials. */
export function resolveMakeWporgUrl(href: string, base = MAKE_WPORG_ORIGIN): string | null {
  try {
    const url = new URL(href, base);
    if (url.origin !== MAKE_WPORG_ORIGIN) return null;
    if (url.username || url.password) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Returns the UTC ISO-8601 timestamp one calendar month before `now`, clamping short months. */
export function oneMonthAgoIso(now: Date = new Date()): string {
  const cutoff = new Date(now.getTime());
  const day = cutoff.getUTCDate();
  cutoff.setUTCDate(1);
  cutoff.setUTCMonth(cutoff.getUTCMonth() - 1);
  const daysInTargetMonth = new Date(Date.UTC(cutoff.getUTCFullYear(), cutoff.getUTCMonth() + 1, 0)).getUTCDate();
  cutoff.setUTCDate(Math.min(day, daysInTargetMonth));
  return cutoff.toISOString();
}

/** Normalizes WP REST API GMT timestamps (which may omit trailing `Z`) to UTC ISO-8601. */
export function normalizeWpUtcIso(value: string): string {
  const trimmed = value.trim();
  const hasZone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed);
  const parsed = new Date(hasZone ? trimmed : `${trimmed}Z`);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`Geçersiz tarih biçimi: ${value}`);
  }
  return parsed.toISOString();
}

class HttpStatusError extends Error {
  readonly status: number;
  constructor(status: number, statusText: string, url: string) {
    super(`${status} ${statusText} for ${url}`);
    this.status = status;
  }
}

interface HttpResult {
  text: string;
  headers: Headers;
}

async function fetchMakeWporg(
  url: string,
  options: {
    fetchFn: typeof fetch;
    signal?: AbortSignal | undefined;
    backoffMs: number;
  },
): Promise<HttpResult> {
  const first = resolveMakeWporgUrl(url);
  if (!first) throw new Error(`Adres make.wordpress.org dışında: ${url}`);

  let wait = options.backoffMs;
  for (let attempt = 1; attempt <= FETCH_ATTEMPTS; attempt += 1) {
    let target = first;
    let response: Response;
    for (let hops = 0; ; hops += 1) {
      response = await options.fetchFn(target, {
        redirect: 'manual',
        headers: { 'user-agent': USER_AGENT },
        ...(options.signal ? { signal: options.signal } : {}),
      });
      if (![301, 302, 303, 307, 308].includes(response.status)) break;
      const location = response.headers.get('location');
      const next = location ? resolveMakeWporgUrl(location, target) : null;
      if (!next) {
        throw new Error(`Yönlendirme make.wordpress.org dışına çıkıyor: ${location ?? '(adres yok)'}`);
      }
      if (hops >= MAX_REDIRECTS) throw new Error(`Çok fazla yönlendirme: ${first}`);
      target = next;
    }

    if (response.ok) {
      return { text: await response.text(), headers: response.headers };
    }
    if (response.status === 429) {
      if (attempt === FETCH_ATTEMPTS) throw new RateLimited(first, FETCH_ATTEMPTS);
      const retryRaw = response.headers.get('retry-after');
      const seconds = retryRaw !== null ? Number(retryRaw) : NaN;
      const asked = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : undefined;
      await sleep(Math.min(asked ?? wait, MAX_RETRY_AFTER_MS), options.signal);
      wait *= 2;
      continue;
    }
    throw new HttpStatusError(response.status, response.statusText, target);
  }

  throw new RateLimited(first, FETCH_ATTEMPTS);
}

/** Strips WordPress.org glossary hovercards and converts post HTML into clean readable text. */
export function extractCleanContentText(contentHtml: string): string {
  if (!contentHtml.trim()) return '';
  const $ = cheerio.load(`<div id="polyglots-root">${contentHtml}</div>`);
  const $root = $('#polyglots-root');

  $root.find('.glossary-item-hidden-content, script, style, .o2-post-actions, .sharedaddy').remove();

  $root.find('li.o2-task-item').each((_, el) => {
    const $li = $(el);
    const done =
      $li.hasClass('o2-task-completed') ||
      $li.find('input[type="checkbox"]').is(':checked') ||
      $li.find('input[type="checkbox"]').attr('checked') !== undefined;
    $li.find('input[type="checkbox"]').remove();
    const itemText = $li.text().replace(/\s+/g, ' ').trim();
    $li.replaceWith(`\n• [${done ? '✓' : ' '}] ${itemText}\n`);
  });

  $root.find('br').replaceWith('\n');
  $root.find('li').each((_, el) => {
    const $li = $(el);
    const text = $li.text().replace(/\s+/g, ' ').trim();
    $li.replaceWith(`\n• ${text}\n`);
  });
  $root.find('p, h1, h2, h3, h4, h5, h6, blockquote, pre, div').each((_, el) => {
    $(el).append('\n\n');
  });

  return $root
    .text()
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

interface O2PostPayload {
  type?: string;
  postID?: number;
  titleRaw?: string;
  titleFiltered?: string;
  contentFiltered?: string;
  cssClasses?: string;
  userLogin?: string;
  userNicename?: string;
  postMeta?: {
    isSticky?: boolean;
    resolvedPostsPostState?: string;
  };
}

function readEmbeddedO2Post($: cheerio.CheerioAPI, wpPostId?: number): O2PostPayload | null {
  let matchedById: O2PostPayload | null = null;
  let genericFallback: O2PostPayload | null = null;

  $('script.o2-data[type="application/json"]').each((_, el) => {
    if (matchedById) return;
    const raw = $(el).text().trim();
    if (!raw) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (!Array.isArray(parsed)) return;

    const attrPostId = Number($(el).attr('data-post-id'));
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const post = item as O2PostPayload;
      if (post.type !== 'post') continue;

      const itemPostId = typeof post.postID === 'number' ? post.postID : Number.isFinite(attrPostId) ? attrPostId : undefined;
      if (wpPostId !== undefined && itemPostId === wpPostId) {
        matchedById = post;
        return;
      }
      if (wpPostId === undefined && !genericFallback && !post.postMeta?.isSticky) {
        genericFallback = post;
      }
    }
  });

  return matchedById ?? genericFallback;
}

function hasCompletedTrTask($: cheerio.CheerioAPI): boolean {
  let foundTr = false;
  let anyUncheckedTr = false;
  $('li.o2-task-item').each((_, el) => {
    const $li = $(el);
    const taskText = $li.attr('data-item-text') || $li.find('.o2-task-item-text').text() || $li.text();
    if (!/#tr_tr\b/i.test(taskText)) return;
    foundTr = true;
    const isChecked =
      $li.hasClass('o2-task-completed') ||
      $li.find('input[type="checkbox"]').is(':checked') ||
      $li.find('input[type="checkbox"]').attr('checked') !== undefined;
    if (!isChecked) anyUncheckedTr = true;
  });
  return foundTr && !anyUncheckedTr;
}

/**
 * Parses an individual `make.wordpress.org/polyglots` post page.
 *
 * A `tr_TR` request counts as `resolved` if either the thread itself was marked
 * done (`resolvedPostsPostState === 'resolved'` / `p2_resolved-resolved`) OR all
 * `#tr_TR` items in a multi-locale `o2-tasks` list were ticked (`o2-task-completed`).
 */
export function parsePolyglotsPostPage(
  html: string,
  fallback: { wpPostId?: number; title?: string; contentHtml?: string } = {},
): { status: PolyglotsStatus; title: string; author: string; contentText: string } {
  const $ = cheerio.load(html);
  const o2Post = readEmbeddedO2Post($, fallback.wpPostId);
  const $targetArticle =
    fallback.wpPostId !== undefined
      ? $(`article#post-${fallback.wpPostId}, article.post-${fallback.wpPostId}`).first()
      : $();
  const $article = fallback.wpPostId === undefined ? $('article.type-post, article.post').first() : $targetArticle;
  if (fallback.wpPostId !== undefined && !o2Post && $article.length === 0) {
    throw new Error(`Polyglots yazısı doğrulanamadı: #${fallback.wpPostId}`);
  }

  const rawTitle =
    o2Post?.titleRaw ||
    (o2Post?.titleFiltered ? decodeHtml(o2Post.titleFiltered) : '') ||
    $article.find('h1.entry-title').first().text().trim() ||
    (fallback.wpPostId === undefined ? $('main h1.entry-title').first().text().trim() : '') ||
    fallback.title ||
    '';
  const title = rawTitle.replace(/\s+/g, ' ').trim();

  const author = (
    o2Post?.userNicename ||
    o2Post?.userLogin ||
    $article.find('.entry-author .author-name, .entry-author a, .o2-post-author').first().text()
  ).trim();

  const contentHtml =
    o2Post?.contentFiltered || $article.find('.entry-content').first().html() || fallback.contentHtml || '';
  const contentText = extractCleanContentText(contentHtml);

  const postResolved =
    o2Post?.postMeta?.resolvedPostsPostState === 'resolved' ||
    String(o2Post?.cssClasses ?? '').includes('p2_resolved-resolved') ||
    $article.hasClass('p2_resolved-resolved');

  const content$ = cheerio.load(contentHtml || '<div></div>');
  const trTaskCompleted =
    hasCompletedTrTask(content$) || ($article.length > 0 ? hasCompletedTrTask(cheerio.load($article.html() || '<div></div>')) : false);

  return {
    status: postResolved || trTaskCompleted ? 'resolved' : 'open',
    title,
    author,
    contentText,
  };
}

interface RowShape {
  id: number;
  wp_post_id: number;
  title: string;
  url: string;
  published_at: string;
  modified_at: string;
  author: string;
  status: PolyglotsStatus;
  content_text: string;
  fetched_at: string;
}

function mapRow(row: RowShape): PolyglotsRequestEntry {
  return {
    id: row.id,
    wpPostId: row.wp_post_id,
    title: row.title,
    url: row.url,
    publishedAt: row.published_at,
    modifiedAt: row.modified_at,
    author: row.author,
    status: row.status,
    contentText: row.content_text,
    fetchedAt: row.fetched_at,
  };
}

/** Reads up to the latest 10 `tr_TR` Polyglots requests within the last 1 month from the local DB. */
export function listPolyglotsRequests(db: Db, now: Date = new Date()): PolyglotsListResult {
  const cutoffIso = oneMonthAgoIso(now);
  const rows = db.prepare(LIST_POLYGLOTS_SQL).all(cutoffIso, MAX_POLYGLOTS_ITEMS) as RowShape[];
  return {
    entries: rows.map(mapRow),
    lastScanAt: getAppSetting(db, LAST_SCAN_SETTING),
    note: getAppSetting(db, NOTE_SETTING) ?? '',
  };
}

/** Saves the user's reusable reply template / note for Polyglots requests. */
export function savePolyglotsNote(db: Db, note: string): string {
  setAppSetting(db, NOTE_SETTING, note);
  return getAppSetting(db, NOTE_SETTING) ?? '';
}

interface WpTagPayload {
  id?: number;
}

async function resolveTrTagId(
  db: Db,
  fetchOptions: { fetchFn: typeof fetch; signal?: AbortSignal | undefined; backoffMs: number },
): Promise<number> {
  const cached = getAppSetting(db, TR_TAG_SETTING);
  if (cached) {
    const parsed = Number(cached);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }

  const { text } = await fetchMakeWporg(
    `${POLYGLOTS_BASE}/wp-json/wp/v2/tags?slug=tr_tr`,
    fetchOptions,
  );
  const tags = JSON.parse(text) as unknown;
  if (!Array.isArray(tags)) throw new Error('Polyglots etiket yanıtı geçersiz.');
  const tag = tags[0] as WpTagPayload | undefined;
  if (tag !== undefined && (!tag || !Number.isInteger(tag.id) || tag.id! <= 0)) {
    throw new Error('Polyglots etiket kimliği geçersiz.');
  }
  const tagId = tag?.id ?? DEFAULT_TR_TAG_ID;
  setAppSetting(db, TR_TAG_SETTING, String(tagId));
  return tagId;
}

interface WpPostPayload {
  id: number;
  date_gmt: string;
  modified_gmt?: string;
  link: string;
  title?: { rendered?: string };
  content?: { rendered?: string };
}

interface CandidatePost {
  wpPostId: number;
  url: string;
  publishedAt: string;
  modifiedAt: string;
  fallbackTitle: string;
  fallbackContentHtml: string;
}

function computeSinceIso(lastScanAt: string | null, cutoffIso: string, now: Date): string {
  if (!lastScanAt) return cutoffIso;
  const lastMs = Date.parse(lastScanAt);
  const cutoffMs = Date.parse(cutoffIso);
  const nowMs = now.getTime();
  if (!Number.isFinite(lastMs) || lastMs <= cutoffMs) return cutoffIso;
  const boundedMs = Math.min(lastMs, nowMs);
  return new Date(Math.max(cutoffMs, boundedMs - SCAN_OVERLAP_MS)).toISOString();
}

async function fetchRecentTrPosts(
  tagId: number,
  sinceIso: string,
  cutoffIso: string,
  fetchOptions: { fetchFn: typeof fetch; signal?: AbortSignal | undefined; backoffMs: number; pauseMs: number },
): Promise<CandidatePost[]> {
  const collected: CandidatePost[] = [];
  let totalPages = 1;

  for (let page = 1; page <= totalPages && page <= MAX_LIST_PAGES; page += 1) {
    if (page > 1) await sleep(fetchOptions.pauseMs, fetchOptions.signal);
    const url =
      `${POLYGLOTS_BASE}/wp-json/wp/v2/posts?tags=${tagId}` +
      `&after=${encodeURIComponent(sinceIso)}&per_page=100&page=${page}` +
      `&orderby=date&order=desc&_fields=id,date_gmt,modified_gmt,link,title,content`;
    const { text, headers } = await fetchMakeWporg(url, fetchOptions);
    const headerPages = Number(headers.get('x-wp-totalpages'));
    if (Number.isInteger(headerPages) && headerPages > 0) totalPages = headerPages;

    const posts = JSON.parse(text) as unknown;
    if (!Array.isArray(posts)) throw new Error('Polyglots yazı listesi yanıtı geçersiz.');
    if (posts.length === 0) break;

    for (const raw of posts as WpPostPayload[]) {
      if (!raw || !Number.isInteger(raw.id) || raw.id <= 0 || typeof raw.link !== 'string' || typeof raw.date_gmt !== 'string' ||
          (raw.modified_gmt !== undefined && typeof raw.modified_gmt !== 'string') ||
          (raw.title?.rendered !== undefined && typeof raw.title.rendered !== 'string') ||
          (raw.content?.rendered !== undefined && typeof raw.content.rendered !== 'string')) {
        throw new Error('Polyglots yazı listesinde geçersiz bir kayıt var.');
      }
      const safeUrl = resolveMakeWporgUrl(raw.link);
      if (!safeUrl) throw new Error(`Polyglots yazı adresi geçersiz: ${raw.link}`);
      const publishedAt = normalizeWpUtcIso(raw.date_gmt);
      if (publishedAt < cutoffIso) continue;
      const modifiedAt = raw.modified_gmt ? normalizeWpUtcIso(raw.modified_gmt) : publishedAt;
      collected.push({
        wpPostId: raw.id,
        url: safeUrl,
        publishedAt,
        modifiedAt,
        fallbackTitle: decodeHtml(raw.title?.rendered ?? ''),
        fallbackContentHtml: raw.content?.rendered ?? '',
      });
    }
  }

  collected.sort((a, b) => (b.publishedAt === a.publishedAt ? b.wpPostId - a.wpPostId : b.publishedAt.localeCompare(a.publishedAt)));
  return collected.slice(0, MAX_POLYGLOTS_ITEMS);
}

/**
 * Incrementally scans `make.wordpress.org/polyglots/` for `tr_TR` requests:
 * - Queries only posts published since the last scan (clamped to the last 1 month).
 * - Re-checks any currently stored `open` rows via their own post URLs.
 * - Returns up to the latest 10 entries in the last 1 month (empty array without error if none).
 */
export async function scanPolyglotsRequests(
  db: Db,
  options: PolyglotsScanOptions = {},
): Promise<PolyglotsScanResult> {
  const fetchFn = options.fetchFn ?? globalThis.fetch;
  const now = options.now ?? new Date();
  const pauseMs = options.pauseMs ?? DEFAULT_PAUSE_MS;
  const backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
  const fetchOpts = { fetchFn, signal: options.signal, backoffMs };
  const cutoffIso = oneMonthAgoIso(now);
  const lastScanAt = getAppSetting(db, LAST_SCAN_SETTING);
  const sinceIso = computeSinceIso(lastScanAt, cutoffIso, now);

  try {
    const tagId = await resolveTrTagId(db, fetchOpts);
    const freshPosts = await fetchRecentTrPosts(tagId, sinceIso, cutoffIso, { ...fetchOpts, pauseMs });
    const freshIds = new Set(freshPosts.map((p) => p.wpPostId));

    const openRows = db
      .prepare(OPEN_POLYGLOTS_SQL)
      .all(cutoffIso, MAX_POLYGLOTS_ITEMS) as Array<{ wp_post_id: number; url: string; published_at: string }>;
    const openToRecheck = openRows.filter((row) => !freshIds.has(row.wp_post_id));

    interface UpsertItem {
      wpPostId: number;
      title: string;
      url: string;
      publishedAt: string;
      modifiedAt: string;
      author: string;
      status: PolyglotsStatus;
      contentText: string;
    }

    const upserts: UpsertItem[] = [];
    const deletedIds: number[] = [];
    let pauseNext = false;

    for (const post of freshPosts) {
      if (pauseNext) await sleep(pauseMs, options.signal);
      pauseNext = true;
      const { text: html } = await fetchMakeWporg(post.url, fetchOpts);
      const parsed = parsePolyglotsPostPage(html, {
        wpPostId: post.wpPostId,
        title: post.fallbackTitle,
        contentHtml: post.fallbackContentHtml,
      });
      upserts.push({
        wpPostId: post.wpPostId,
        title: parsed.title || post.fallbackTitle || `#${post.wpPostId}`,
        url: post.url,
        publishedAt: post.publishedAt,
        modifiedAt: post.modifiedAt,
        author: parsed.author,
        status: parsed.status,
        contentText: parsed.contentText,
      });
    }

    for (const openRow of openToRecheck) {
      const safeUrl = resolveMakeWporgUrl(openRow.url);
      if (!safeUrl) continue;
      if (pauseNext) await sleep(pauseMs, options.signal);
      pauseNext = true;
      try {
        const { text: html } = await fetchMakeWporg(safeUrl, fetchOpts);
        const parsed = parsePolyglotsPostPage(html, { wpPostId: openRow.wp_post_id });
        upserts.push({
          wpPostId: openRow.wp_post_id,
          title: parsed.title,
          url: safeUrl,
          publishedAt: openRow.published_at,
          modifiedAt: now.toISOString(),
          author: parsed.author,
          status: parsed.status,
          contentText: parsed.contentText,
        });
      } catch (err: unknown) {
        if (err instanceof HttpStatusError && (err.status === 404 || err.status === 410)) {
          deletedIds.push(openRow.wp_post_id);
          continue;
        }
        throw err;
      }
    }

    const fetchedAt = now.toISOString();
    const upsertStmt = db.prepare(`
      INSERT INTO polyglots_requests (wp_post_id, title, url, published_at, modified_at, author, status, content_text, fetched_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(wp_post_id) DO UPDATE SET
        title        = CASE WHEN excluded.title != '' THEN excluded.title ELSE polyglots_requests.title END,
        url          = excluded.url,
        modified_at  = excluded.modified_at,
        author       = CASE WHEN excluded.author != '' THEN excluded.author ELSE polyglots_requests.author END,
        status       = excluded.status,
        content_text = CASE WHEN excluded.content_text != '' THEN excluded.content_text ELSE polyglots_requests.content_text END,
        fetched_at   = excluded.fetched_at
    `);
    const deleteByPostIdStmt = db.prepare(`DELETE FROM polyglots_requests WHERE wp_post_id = ?`);
    const purgeOldStmt = db.prepare(`DELETE FROM polyglots_requests WHERE published_at < ?`);

    db.transaction(() => {
      for (const item of upserts) {
        upsertStmt.run(
          item.wpPostId,
          item.title,
          item.url,
          item.publishedAt,
          item.modifiedAt,
          item.author,
          item.status,
          item.contentText,
          fetchedAt,
        );
      }
      for (const wpPostId of deletedIds) {
        deleteByPostIdStmt.run(wpPostId);
      }
      purgeOldStmt.run(cutoffIso);
      setAppSetting(db, LAST_SCAN_SETTING, fetchedAt);
    })();

    return {
      ...listPolyglotsRequests(db, now),
      scanned: {
        newFound: freshPosts.length,
        recheckedOpen: openToRecheck.length,
        updated: upserts.length,
      },
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    logMessage(db, {
      level: 'error',
      category: 'polyglots',
      message: `Polyglots tr_TR taraması başarısız: ${message}`,
    });
    throw err;
  }
}

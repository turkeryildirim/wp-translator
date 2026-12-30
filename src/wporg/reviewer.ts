import * as cheerio from 'cheerio';
import { RateLimited } from './fetch.ts';
import { wporgFetch } from './limiter.ts';

export interface QueueRow {
  rowId: string;
  originalId: number;
  translationId: number;
  source: string;
  sourcePlural?: string | undefined;
  translation: string;
  translationPlural?: string | undefined;
  context?: string | undefined;
  status?: string | undefined;
  approveNonce?: string | undefined;
  rejectNonce?: string | undefined;
  /** Nonce of the editor row's save button (`add-translation_<original id>`). */
  saveNonce?: string | undefined;
}

export interface QueuePageResult {
  setStatusUrl: string;
  /** Where the editor posts a new translation (`$gp_editor_options.url`). */
  saveUrl: string;
  rows: QueueRow[];
  nextPageUrl?: string | undefined;
}

export const WPORG_ORIGIN = 'https://translate.wordpress.org';

/**
 * Resolve a link against translate.wordpress.org and return it only when the
 * result is still on that origin; null otherwise (or when it cannot be parsed).
 * Relative, protocol-relative and absolute hrefs are all resolved the same way,
 * so `//evil.example/` and `https://translate.wordpress.org.evil.example/` are
 * refused rather than trusted for starting with `http`.
 */
export function resolveWporgUrl(raw: string, base: string = WPORG_ORIGIN): string | null {
  try {
    const url = new URL(raw, base);
    return url.origin === WPORG_ORIGIN ? url.toString() : null;
  } catch {
    return null;
  }
}

/**
 * Refuse any URL that is not on translate.wordpress.org.
 *
 * The page's own script and pager links decide where the session cookie and a
 * status POST are sent, so a changed or tampered page must not be able to point
 * them elsewhere.
 */
function assertWporgUrl(url: string, what: string): void {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    throw new Error(`${what} geçerli bir adres değil: ${url}`);
  }
  if (origin !== WPORG_ORIGIN) {
    throw new Error(`${what} ${WPORG_ORIGIN} dışında bir adrese işaret ediyor: ${url}`);
  }
}

/** The value of a JS string literal as written in page script, JSON escapes resolved. */
function resolveJsLiteral(literal: string): string {
  const quote = literal[0];
  const inner = literal.slice(1, -1);
  const asJson =
    quote === '"' ? literal : `"${inner.replace(/\\'/g, "'").replace(/"/g, '\\"')}"`;
  try {
    const value: unknown = JSON.parse(asJson);
    if (typeof value === 'string') return value;
  } catch {
    // fall through
  }
  throw new Error(`Sayfadaki set_status_url okunamadı: ${literal}`);
}

const DEFAULT_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36';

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
    .replace(/&minus;/g, '-');
}

function extractCellForms($: cheerio.CheerioAPI, $cell: cheerio.Cheerio<any>, spanClass: string): string[] {
  const $lis = $cell.find('ul li');
  if ($lis.length > 0) {
    const forms: string[] = [];
    $lis.each((_, li) => {
      const $span = $(li).find(`.${spanClass}`);
      forms.push($span.length > 0 ? $span.text() : $(li).text());
    });
    return forms.length > 0 ? forms : [''];
  }

  const $span = $cell.find(`.${spanClass}`);
  return $span.length > 0 ? [$span.text()] : [$cell.text()];
}

/**
 * Parses rows, status URL, and next page link from a GlotPress translation set page HTML using Cheerio.
 */
export function parseQueuePage(html: string, pageUrl: string): QueuePageResult {
  let setStatusUrl = '';
  const statusMatch =
    /set_status_url["']?\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')/i.exec(html);
  if (statusMatch && statusMatch[1] && statusMatch[1].length > 2) {
    const raw = resolveJsLiteral(statusMatch[1]);
    setStatusUrl = new URL(raw, pageUrl).toString();
  } else {
    const base = pageUrl.split('?')[0]!;
    setStatusUrl = base.endsWith('/') ? `${base}-set-status/` : `${base}/-set-status/`;
  }

  assertWporgUrl(setStatusUrl, 'GlotPress durum güncelleme adresi (set_status_url)');

  const saveUrl = saveUrlOf(html, pageUrl);
  assertWporgUrl(saveUrl, 'GlotPress çeviri kaydetme adresi (url)');

  const $ = cheerio.load(html);
  const rows: QueueRow[] = [];

  $('tr.preview').each((_, el) => {
    const $row = $(el);
    const rowId = ($row.attr('row') ?? '').trim();
    if (!rowId) return;

    const [origStr, transStr] = rowId.split('-');
    const originalId = Number(origStr);
    const translationId = transStr ? Number(transStr) : null;
    if (!Number.isFinite(originalId) || originalId === 0 || !translationId) return;

    const classAttr = $row.attr('class') ?? '';
    const rowStatusMatch = /\bstatus-([a-z]+)\b/i.exec(classAttr);
    const status = rowStatusMatch && rowStatusMatch[1] ? rowStatusMatch[1].toLowerCase() : undefined;

    // Source cell
    const $origCell = $row.find('td.original');
    const srcForms = extractCellForms($, $origCell, 'original-text');

    // Translation cell
    const $transCell = $row.find('td.translation');
    const transForms = extractCellForms($, $transCell, 'translation-text');

    // Context bubble
    const $context = $row.find('.context.bubble');
    const context = $context.length > 0 ? $context.text().trim() : undefined;

    // Approve & reject nonces
    const approveNonce =
      $row.find('button.inline-action-approve, button.approve').first().attr('data-nonce') || undefined;
    const rejectNonce =
      $row.find('button.inline-action-reject, button.reject').first().attr('data-nonce') || undefined;

    // The save button lives in the editor row tied to this preview row. The
    // "save as waiting" twin of stock GlotPress carries `data-status`.
    let saveNonce: string | undefined;
    $('tr.editor').each((_, editor) => {
      if (($(editor).attr('row') ?? '').trim() !== rowId) return undefined;
      saveNonce =
        $(editor)
          .find('button.translation-actions__save, button.ok')
          .filter((_, button) => !$(button).attr('data-status'))
          .first()
          .attr('data-nonce') || undefined;
      return false;
    });

    rows.push({
      rowId,
      originalId,
      translationId,
      source: srcForms[0] ?? '',
      ...(srcForms[1] ? { sourcePlural: srcForms[1] } : {}),
      translation: transForms[0] ?? '',
      ...(transForms[1] ? { translationPlural: transForms[1] } : {}),
      ...(context ? { context } : {}),
      ...(status ? { status } : {}),
      approveNonce,
      rejectNonce,
      ...(saveNonce ? { saveNonce } : {}),
    });
  });

  // Next page detection
  let nextPageUrl: string | undefined;
  let nextHref: string | undefined;
  $('div.paging a').each((_, el) => {
    const $a = $(el);
    const isNext =
      $a.hasClass('next') ||
      /(?:→|&rarr;|Next|Sonraki)/i.test($a.text()) ||
      /\bnext\b/i.test($a.attr('class') ?? '');
    if (isNext) {
      nextHref = $a.attr('href');
      return false; // break loop
    }
  });

  if (nextHref) {
    const raw = decodeHtml(nextHref).trim();
    nextPageUrl = new URL(raw, pageUrl).toString();
    assertWporgUrl(nextPageUrl, 'Sonraki sayfa bağlantısı');
  }

  return {
    setStatusUrl,
    saveUrl,
    rows,
    nextPageUrl,
  };
}

/**
 * The address the GlotPress editor saves to: `url` of `$gp_editor_options`, or
 * the page's own address without its query (that is how GlotPress builds it).
 */
function saveUrlOf(html: string, pageUrl: string): string {
  const options = /\$gp_editor_options\s*=\s*(\{[^\n]*?\});/.exec(html);
  if (options && options[1]) {
    try {
      const parsed: unknown = JSON.parse(options[1]);
      const url = (parsed as { url?: unknown } | null)?.url;
      if (typeof url === 'string' && url) return new URL(url, pageUrl).toString();
    } catch {
      // Fall through to the page address.
    }
  }
  const base = pageUrl.split(/[?#]/)[0]!;
  return base.endsWith('/') ? base : `${base}/`;
}

/**
 * Fetches one page of a GlotPress translation queue and parses its rows.
 */
export async function fetchQueuePage(
  url: string,
  cookie: string,
  signal?: AbortSignal,
  /** Times the request from the moment it is sent. */
  timeoutMs?: number,
): Promise<QueuePageResult> {
  assertWporgUrl(url, 'Kuyruk sayfası adresi');
  const fetchInit: RequestInit = {
    headers: {
      Cookie: cookie.trim(),
      'User-Agent': DEFAULT_USER_AGENT,
    },
  };
  if (signal) fetchInit.signal = signal;
  const res = await wporgFetch(url, fetchInit, { timeoutMs });

  if (res.status === 429) throw new RateLimited(url, 1);
  if (!res.ok) {
    throw new Error(`GlotPress kuyruk sayfası açılamadı (HTTP ${res.status}): ${url}`);
  }

  const html = await res.text();
  return parseQueuePage(html, url);
}

/**
 * GlotPress answered, and the answer is clear that the change was not made (a
 * 4xx, a login redirect, a stated refusal). Any other failure of a write that
 * left leaves its outcome unknown.
 */
export class RefusedError extends Error {}

const isClientError = (status: number): boolean => status >= 400 && status < 500;

/** A redirect to, or an answer from, the sign-in page: the session did not act. */
function isLogin(response: Response, requestUrl: string): boolean {
  const location = response.headers.get('location');
  return [response.url, location].some((value) => {
    if (!value) return false;
    const url = new URL(value, requestUrl);
    return url.hostname === 'login.wordpress.org' || url.pathname === '/wp-login.php';
  });
}

/**
 * Changes a translation's status on translate.wordpress.org (e.g. approve or reject).
 */
export async function setTranslationStatus(
  setStatusUrl: string,
  translationId: number,
  status: 'current' | 'rejected',
  nonce: string,
  cookie: string,
  signal?: AbortSignal,
  /** Called as the POST leaves the request gate. */
  onSend?: () => void,
): Promise<boolean> {
  assertWporgUrl(setStatusUrl, 'GlotPress durum güncelleme adresi');
  const body = new URLSearchParams({
    translation_id: String(translationId),
    status,
    _gp_route_nonce: nonce,
  });

  const postInit: RequestInit = {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookie.trim(),
      'User-Agent': DEFAULT_USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: setStatusUrl,
    },
    body: body.toString(),
  };
  if (signal) postInit.signal = signal;
  const res = await wporgFetch(setStatusUrl, postInit, { write: true, onSend });
  if (res.status === 429) throw new RateLimited(setStatusUrl, 1);

  const finalUrl = res.url ? new URL(res.url) : new URL(setStatusUrl);
  const expectedUrl = new URL(setStatusUrl);
  const loginPage = isLogin(res, setStatusUrl);
  const header = res.headers.get('x-glotpress-filter-counts');
  let validCounts = false;
  if (header) {
    try {
      const counts: unknown = JSON.parse(header);
      const fields = ['translated', 'untranslated', 'waiting', 'changesrequested', 'fuzzy', 'warnings'];
      validCounts = typeof counts === 'object' && counts !== null && !Array.isArray(counts) &&
        fields.every((field) => {
          const value = (counts as Record<string, unknown>)[field];
          return typeof value === 'string' && /^\d[\d\s.,\u00a0\u202f]*$/u.test(value);
        });
    } catch {
      validCounts = false;
    }
  }
  const responseBody = await res.text();
  // A bare `{"ok":true}` is not confirmation: only the returned row carrying the
  // new status, or GlotPress's own filter-counts header, shows the change landed.
  const $ = cheerio.load(responseBody, {}, false);
  let matchingRow = false;
  $('tr.preview').each((_, row) => {
    const rowId = $(row).attr('row') ?? '';
    if (rowId.endsWith(`-${translationId}`) && $(row).hasClass(`status-${status}`)) {
      matchingRow = true;
    }
  });
  if (!res.ok || finalUrl.origin !== expectedUrl.origin || loginPage || (!matchingRow && !validCounts)) {
    const excerpt = $.text().replace(/\s+/g, ' ').trim().slice(0, 200);
    const Failure = loginPage || isClientError(res.status) ? RefusedError : Error;
    throw new Failure(`GlotPress durum güncellemesi doğrulanamadı (HTTP ${res.status}): ${excerpt}`);
  }

  return true;
}

/**
 * Saves a new singular translation for an original on translate.wordpress.org,
 * the way the editor's save button does. For a validator the new translation
 * becomes current and GlotPress retires the waiting and fuzzy submissions of
 * the same original (`GP_Translation::set_as_current`).
 *
 * Success is only the returned row carrying `status-current`. GlotPress answers
 * 200 with plain text for "Identical … translation already exists." and for
 * validation errors, so the status code alone proves nothing.
 */
export class DuplicateTranslationError extends RefusedError {}

export async function submitTranslation(
  saveUrl: string,
  originalId: number,
  text: string,
  nonce: string,
  cookie: string,
  signal?: AbortSignal,
  /** Called as the POST leaves the request gate. */
  onSend?: () => void,
): Promise<boolean> {
  assertWporgUrl(saveUrl, 'GlotPress çeviri kaydetme adresi');
  const body = new URLSearchParams({ original_id: String(originalId), _gp_route_nonce: nonce });
  body.append(`translation[${originalId}][]`, text);

  const postInit: RequestInit = {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: cookie.trim(),
      'User-Agent': DEFAULT_USER_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: saveUrl,
    },
    body: body.toString(),
  };
  if (signal) postInit.signal = signal;
  const res = await wporgFetch(saveUrl, postInit, { write: true, onSend });
  if (res.status === 429) throw new RateLimited(saveUrl, 1);
  const responseBody = await res.text();

  let rowHtml: string | undefined;
  try {
    const parsed: unknown = JSON.parse(responseBody);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const value = (parsed as Record<string, unknown>)[String(originalId)];
      if (typeof value === 'string') rowHtml = value;
    }
  } catch {
    rowHtml = undefined;
  }

  const excerpt = (html: string): string =>
    cheerio.load(html, {}, false).text().replace(/\s+/g, ' ').trim().slice(0, 200);
  if (res.ok && rowHtml === undefined && /^Identical (?:current or waiting|current|waiting|fuzzy) translation already exists\.$/.test(excerpt(responseBody))) {
    throw new DuplicateTranslationError(excerpt(responseBody));
  }
  if (!res.ok || rowHtml === undefined) {
    const Failure = isLogin(res, saveUrl) || isClientError(res.status) ? RefusedError : Error;
    throw new Failure(`GlotPress öneriyi kaydetmedi (HTTP ${res.status}): ${excerpt(responseBody)}`);
  }
  const $ = cheerio.load(`<table>${rowHtml}</table>`);
  if ($('tr.preview.status-current').length === 0) {
    throw new RefusedError(
      'GlotPress öneriyi kaydetti ama geçerli çeviri yapmadı (dönen satır "current" değil); translate.wordpress.org üzerinde kontrol edin.',
    );
  }
  return true;
}

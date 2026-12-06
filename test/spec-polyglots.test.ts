import type { AddressInfo } from 'node:net';
import { readFileSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { getAppSetting, setAppSetting } from '../src/db/appSettings.ts';
import { startServer } from '../src/server/http.ts';
import {
  extractCleanContentText,
  LAST_SCAN_SETTING,
  listPolyglotsRequests,
  oneMonthAgoIso,
  parsePolyglotsPostPage,
  resolveMakeWporgUrl,
  scanPolyglotsRequests,
} from '../src/wporg/polyglots.ts';

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function htmlResponse(html: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });
}

function buildPostHtml(opts: {
  wpPostId?: number;
  postState: 'open' | 'resolved';
  title: string;
  author?: string;
  contentHtml: string;
}): string {
  const resolvedValue = opts.postState === 'resolved' ? 'resolved' : 'unresolved';
  const payload = [
    {
      type: 'post',
      ...(opts.wpPostId !== undefined ? { postID: opts.wpPostId } : {}),
      titleRaw: opts.title,
      titleFiltered: opts.title,
      contentFiltered: opts.contentHtml,
      cssClasses: `post p2_resolved-${resolvedValue}`,
      userNicename: opts.author ?? 'author',
      postMeta: { isSticky: false, resolvedPostsPostState: resolvedValue },
    },
  ];
  const postAttr = opts.wpPostId !== undefined ? ` id="post-${opts.wpPostId}"` : '';
  const dataAttr =
    opts.wpPostId !== undefined
      ? ` id="o2-data-${opts.wpPostId}" data-post-id="${opts.wpPostId}"`
      : ` id="o2-data-1"`;
  return `<!doctype html><html><body>
    <article${postAttr} class="post p2_resolved-${resolvedValue}">
      <h1 class="entry-title">${opts.title}</h1>
      <div class="entry-content">${opts.contentHtml}</div>
    </article>
    <script class="o2-data"${dataAttr} type="application/json">${JSON.stringify(payload)}</script>
  </body></html>`;
}

describe('polyglots HTML and o2 parsing', () => {
  it('treats an unresolved post with an unchecked #tr_TR task as open', () => {
    const html = buildPostHtml({
      postState: 'open',
      title: 'PTE Request for Sample Plugin',
      author: 'devuser',
      contentHtml: `
        <p>Please grant <span class="glossary-item-container">PTE<span class="glossary-item-hidden-content">Glossary bloat</span></span> for Turkish.</p>
        <ul class="o2-tasks">
          <li class="o2-task-item" data-item-text="#tr_TR – @devuser"><input type="checkbox" disabled> <span class="o2-task-item-text">#tr_TR – @devuser</span></li>
        </ul>
      `,
    });
    const parsed = parsePolyglotsPostPage(html);
    expect(parsed.status).toBe('open');
    expect(parsed.title).toBe('PTE Request for Sample Plugin');
    expect(parsed.author).toBe('devuser');
    expect(parsed.contentText).toContain('Please grant PTE for Turkish.');
    expect(parsed.contentText).not.toContain('Glossary bloat');
    expect(parsed.contentText).toContain('• [ ] #tr_TR – @devuser');
  });

  it('treats a resolved post as resolved even when #tr_TR checkbox was not ticked', () => {
    const html = buildPostHtml({
      postState: 'resolved',
      title: 'PTE Request for NovoVerify',
      contentHtml: `
        <ul class="o2-tasks">
          <li class="o2-task-item" data-item-text="#tr_TR – @berkay"><input type="checkbox" disabled> #tr_TR – @berkay</li>
        </ul>
      `,
    });
    expect(parsePolyglotsPostPage(html).status).toBe('resolved');
  });

  it('treats an unresolved multi-locale post as resolved when #tr_TR task is completed', () => {
    const html = buildPostHtml({
      postState: 'open',
      title: 'PTE Request for Rich Showcase (vi, tr_TR)',
      contentHtml: `
        <ul class="o2-tasks">
          <li class="o2-task-item" data-item-text="#vi – @kiemhd"><input type="checkbox" disabled> #vi – @kiemhd</li>
          <li class="o2-task-item o2-task-completed" data-item-text="#tr_TR – @cmedya"><input type="checkbox" disabled checked> #tr_TR – @cmedya</li>
        </ul>
      `,
    });
    const parsed = parsePolyglotsPostPage(html);
    expect(parsed.status).toBe('resolved');
    expect(parsed.contentText).toContain('• [ ] #vi – @kiemhd');
    expect(parsed.contentText).toContain('• [✓] #tr_TR – @cmedya');
  });

  it('rejects off-origin and credentialed URLs', () => {
    expect(resolveMakeWporgUrl('https://make.wordpress.org/polyglots/2026/12/01/test/')).toBe(
      'https://make.wordpress.org/polyglots/2026/12/01/test/',
    );
    expect(resolveMakeWporgUrl('https://evil.example/polyglots/')).toBeNull();
    expect(resolveMakeWporgUrl('http://make.wordpress.org/polyglots/')).toBeNull();
    expect(resolveMakeWporgUrl('https://user:pass@make.wordpress.org/polyglots/')).toBeNull();
  });

  it('extracts clean text safely when HTML is empty', () => {
    expect(extractCleanContentText('')).toBe('');
  });

  it('ignores sticky welcome o2-data blocks and matches the requested wpPostId', () => {
    const html = `<!doctype html><html><body>
      <div class="entry-content clear"><p>Welcome to the official blog of the translator team...</p></div>
      <script class="o2-data" id="o2-data-3708" data-post-id="3708" type="application/json">${JSON.stringify([
        {
          type: 'post',
          postID: 3708,
          titleRaw: 'Welcome',
          contentFiltered: '<p>Welcome to the official blog...</p>',
          postMeta: { isSticky: true, resolvedPostsPostState: 'resolved' },
        },
      ])}</script>
      <script class="o2-data" id="o2-data-76980" data-post-id="76980" type="application/json">${JSON.stringify([
        {
          type: 'post',
          postID: 76980,
          titleRaw: 'PTE Request for Taxten',
          contentFiltered: '<p>Actual plugin request body</p>',
          userNicename: 'taxten',
          postMeta: { isSticky: false, resolvedPostsPostState: 'unresolved' },
        },
      ])}</script>
    </body></html>`;
    const parsed = parsePolyglotsPostPage(html, { wpPostId: 76980 });
    expect(parsed.status).toBe('open');
    expect(parsed.title).toBe('PTE Request for Taxten');
    expect(parsed.contentText).toBe('Actual plugin request body');
  });

  it('does not mix an unrelated resolved article into a verified embedded post', () => {
    const html = `<article id="post-7" class="post p2_resolved-resolved"><h1 class="entry-title">Wrong</h1></article>
      <script class="o2-data" data-post-id="42" type="application/json">${JSON.stringify([
        { type: 'post', postID: 42, titleRaw: 'Correct', contentFiltered: '<p>Correct body</p>',
          postMeta: { resolvedPostsPostState: 'unresolved' } },
      ])}</script>`;
    expect(parsePolyglotsPostPage(html, { wpPostId: 42 })).toMatchObject({
      title: 'Correct', contentText: 'Correct body', status: 'open',
    });
  });

  it('uses a matching article even when unrelated embedded data is present', () => {
    const html = `<article id="post-42" class="post"><h1 class="entry-title">Correct</h1>
      <div class="entry-content">Correct body</div></article>
      <script class="o2-data" type="application/json">${JSON.stringify([
        { type: 'post', titleRaw: 'Wrong', cssClasses: 'p2_resolved-resolved' },
      ])}</script>`;
    expect(parsePolyglotsPostPage(html, { wpPostId: 42 })).toMatchObject({
      title: 'Correct', contentText: 'Correct body', status: 'open',
    });
  });

  it('rejects a page containing no verified target even when fallback content exists', () => {
    const html = buildPostHtml({ wpPostId: 7, postState: 'resolved', title: 'Wrong', contentHtml: 'Wrong' });
    expect(() => parsePolyglotsPostPage(html, { wpPostId: 42, title: 'Fallback' })).toThrow(/#42/);
  });

  it('stays open when one #tr_TR task is ticked but another #tr_TR task is still unchecked', () => {
    const html = buildPostHtml({
      postState: 'open',
      title: 'Two plugins for Turkish',
      contentHtml: `
        <ul class="o2-tasks">
          <li class="o2-task-item o2-task-completed" data-item-text="#tr_TR – plugin A"><input type="checkbox" disabled checked> #tr_TR – plugin A</li>
          <li class="o2-task-item" data-item-text="#tr_TR – plugin B"><input type="checkbox" disabled> #tr_TR – plugin B</li>
        </ul>
      `,
    });
    expect(parsePolyglotsPostPage(html).status).toBe('open');
  });

  it('clamps short months in oneMonthAgoIso and avoids double-decoding entities', () => {
    expect(oneMonthAgoIso(new Date('2026-03-31T10:00:00.000Z'))).toBe('2026-02-28T10:00:00.000Z');
    expect(extractCleanContentText('<p>Use &amp;lt;b&amp;gt; tags</p>')).toBe('Use &lt;b&gt; tags');
  });
});

describe('polyglots local store & incremental scanner', () => {
  it.each([
    ['object', { code: 'unexpected' }],
    ['malformed row', [{ id: 5, date_gmt: '2026-12-01T12:00:00', link: 42 }]],
    ['off-origin link', [{ id: 5, date_gmt: '2026-12-01T12:00:00', link: 'https://example.com/' }]],
  ])('rejects a %s list response without advancing the scan or discarding records', async (_name, payload) => {
    const db = openDb(':memory:');
    const last = '2026-12-01T00:00:00.000Z';
    setAppSetting(db, LAST_SCAN_SETTING, last);
    db.prepare(`INSERT INTO polyglots_requests
      (wp_post_id, title, url, published_at, modified_at, status, content_text)
      VALUES (42, 'Original', 'https://make.wordpress.org/polyglots/42/', ?, ?, 'open', 'Original body')`).run(last, last);
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) =>
      String(input).includes('/tags') ? jsonResponse([{ id: 389 }]) : jsonResponse(payload),
    ) as unknown as typeof fetch;

    await expect(scanPolyglotsRequests(db, {
      fetchFn, now: new Date('2026-12-02T00:00:00.000Z'), pauseMs: 0,
    })).rejects.toThrow(/Polyglots/);
    expect(getAppSetting(db, LAST_SCAN_SETTING)).toBe(last);
    expect(db.prepare('SELECT title, status, content_text FROM polyglots_requests WHERE wp_post_id = 42').get())
      .toEqual({ title: 'Original', status: 'open', content_text: 'Original body' });
    expect(db.prepare("SELECT count(*) AS n FROM system_logs WHERE level = 'error' AND category = 'polyglots'").get())
      .toEqual({ n: 1 });
    db.close();
  });

  it('keeps the existing row and scan time when a rechecked page belongs to another post', async () => {
    const db = openDb(':memory:');
    const last = '2026-12-01T00:00:00.000Z';
    setAppSetting(db, LAST_SCAN_SETTING, last);
    db.prepare(`INSERT INTO polyglots_requests
      (wp_post_id, title, url, published_at, modified_at, status, content_text)
      VALUES (42, 'Original', 'https://make.wordpress.org/polyglots/42/', ?, ?, 'open', 'Original body')`).run(last, last);
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/tags')) return jsonResponse([{ id: 389 }]);
      if (url.includes('/posts')) return jsonResponse([]);
      return htmlResponse(buildPostHtml({ wpPostId: 7, postState: 'resolved', title: 'Wrong', contentHtml: 'Wrong' }));
    }) as unknown as typeof fetch;
    await expect(scanPolyglotsRequests(db, {
      fetchFn, now: new Date('2026-12-02T00:00:00.000Z'), pauseMs: 0,
    })).rejects.toThrow(/#42/);
    expect(getAppSetting(db, LAST_SCAN_SETTING)).toBe(last);
    expect(db.prepare('SELECT title, status, content_text FROM polyglots_requests WHERE wp_post_id = 42').get())
      .toEqual({ title: 'Original', status: 'open', content_text: 'Original body' });
    db.close();
  });

  it('does not store a newly listed post when its page contains a different post', async () => {
    const db = openDb(':memory:');
    const now = new Date('2026-12-02T00:00:00.000Z');
    const fetchFn = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/tags')) return jsonResponse([{ id: 389 }]);
      if (url.includes('/posts')) return jsonResponse([{
        id: 42, date_gmt: '2026-12-01T12:00:00', link: 'https://make.wordpress.org/polyglots/42/',
        title: { rendered: 'Correct' }, content: { rendered: 'Correct body' },
      }]);
      return htmlResponse(buildPostHtml({ wpPostId: 7, postState: 'resolved', title: 'Wrong', contentHtml: 'Wrong' }));
    }) as unknown as typeof fetch;
    await expect(scanPolyglotsRequests(db, { fetchFn, now, pauseMs: 0 })).rejects.toThrow(/#42/);
    expect(getAppSetting(db, LAST_SCAN_SETTING)).toBeNull();
    expect(listPolyglotsRequests(db, now).entries).toEqual([]);
    db.close();
  });

  it('rejects a malformed tag response without caching a fallback or advancing the scan', async () => {
    const db = openDb(':memory:');
    const fetchFn = vi.fn(async () => jsonResponse({ code: 'unexpected' })) as unknown as typeof fetch;
    await expect(scanPolyglotsRequests(db, { fetchFn, pauseMs: 0 })).rejects.toThrow(/etiket yanıtı/);
    expect(getAppSetting(db, LAST_SCAN_SETTING)).toBeNull();
    expect(getAppSetting(db, 'polyglots_tr_tag_id')).toBeNull();
    db.close();
  });

  it('returns empty list without error when there are no posts in the last 1 month', async () => {
    const db = openDb(':memory:');
    const now = new Date('2026-12-02T12:00:00.000Z');
    const mockFetch = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      if (url.includes('/wp-json/wp/v2/tags')) return jsonResponse([{ id: 389 }]);
      if (url.includes('/wp-json/wp/v2/posts')) return jsonResponse([], 200, { 'x-wp-totalpages': '0' });
      throw new Error(`Unexpected fetch: ${url}`);
    }) as unknown as typeof fetch;

    const result = await scanPolyglotsRequests(db, { fetchFn: mockFetch, now, pauseMs: 0, backoffMs: 0 });
    expect(result.entries).toEqual([]);
    expect(result.lastScanAt).toBe(now.toISOString());
    expect(result.scanned).toEqual({ newFound: 0, recheckedOpen: 0, updated: 0 });
    expect(listPolyglotsRequests(db, now).entries).toEqual([]);
    db.close();
  });

  it('caps stored/listed entries to latest 10 within 1 month and scans incrementally + rechecks open URLs', async () => {
    const db = openDb(':memory:');
    const day1 = new Date('2026-12-01T12:00:00.000Z');

    // Return 12 posts from REST API; only the newest 10 should be fetched/returned.
    const postsBatch1 = Array.from({ length: 12 }, (_, idx) => {
      const num = 100 + idx;
      const day = String(15 + Math.floor(idx / 2)).padStart(2, '0');
      const hour = String(10 + (idx % 2)).padStart(2, '0');
      return {
        id: num,
        date_gmt: `2026-11-${day}T${hour}:00:00`,
        modified_gmt: `2026-11-${day}T${hour}:00:00`,
        link: `https://make.wordpress.org/polyglots/2026/11/${day}/req-${num}/`,
        title: { rendered: `Request ${num}` },
        content: { rendered: `<p>Body ${num}</p>` },
      };
    });

    const fetchedUrlsDay1: string[] = [];
    const fetchDay1 = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      fetchedUrlsDay1.push(url);
      if (url.includes('/wp-json/wp/v2/tags')) return jsonResponse([{ id: 389 }]);
      if (url.includes('/wp-json/wp/v2/posts')) return jsonResponse(postsBatch1, 200, { 'x-wp-totalpages': '1' });
      const match = /req-(\d+)/.exec(url);
      if (match) {
        const id = Number(match[1]);
        return htmlResponse(
          buildPostHtml({
            wpPostId: id,
            postState: id === 111 ? 'open' : 'resolved',
            title: `PTE Request #${id}`,
            contentHtml: `<p>Details for ${id}</p>`,
          }),
        );
      }
      throw new Error(`Unexpected URL: ${url}`);
    }) as unknown as typeof fetch;

    const first = await scanPolyglotsRequests(db, { fetchFn: fetchDay1, now: day1, pauseMs: 0, backoffMs: 0 });
    expect(first.entries).toHaveLength(10);
    expect(first.entries[0]!.wpPostId).toBe(111);
    expect(first.entries[0]!.status).toBe('open');
    expect(first.entries[1]!.status).toBe('resolved');
    expect(first.scanned).toEqual({ newFound: 10, recheckedOpen: 0, updated: 10 });
    // Post 100 and 101 were beyond the newest 10, so their individual URLs were not fetched.
    expect(fetchedUrlsDay1.some((u) => u.includes('req-100'))).toBe(false);

    // Day 2: incremental scan uses after ~ day1 (not 1 month ago), finds 1 new post,
    // and rechecks previously open post 111 (which is now resolved).
    const day2 = new Date('2026-12-02T12:00:00.000Z');
    const fetchedUrlsDay2: string[] = [];
    const fetchDay2 = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      fetchedUrlsDay2.push(url);
      if (url.includes('/wp-json/wp/v2/posts')) {
        const afterParam = new URL(url).searchParams.get('after')!;
        expect(afterParam > oneMonthAgoIso(day2)).toBe(true);
        expect(afterParam.startsWith('2026-12-01T11:59:00')).toBe(true);
        return jsonResponse([
          {
            id: 112,
            date_gmt: '2026-12-02T09:00:00',
            modified_gmt: '2026-12-02T09:00:00',
            link: 'https://make.wordpress.org/polyglots/2026/12/02/req-112/',
            title: { rendered: 'Request 112' },
            content: { rendered: '<p>Body 112</p>' },
          },
        ]);
      }
      if (url.includes('req-112')) {
        return htmlResponse(
          buildPostHtml({ wpPostId: 112, postState: 'open', title: 'PTE Request #112', contentHtml: '<p>New open request</p>' }),
        );
      }
      if (url.includes('req-111')) {
        return htmlResponse(
          buildPostHtml({ wpPostId: 111, postState: 'resolved', title: 'PTE Request #111', contentHtml: '<p>Now resolved</p>' }),
        );
      }
      throw new Error(`Unexpected URL on day 2: ${url}`);
    }) as unknown as typeof fetch;

    const second = await scanPolyglotsRequests(db, { fetchFn: fetchDay2, now: day2, pauseMs: 0, backoffMs: 0 });
    expect(second.scanned).toEqual({ newFound: 1, recheckedOpen: 1, updated: 2 });
    expect(second.entries).toHaveLength(10);
    expect(second.entries[0]!.wpPostId).toBe(112);
    expect(second.entries[0]!.status).toBe('open');
    expect(second.entries[1]!.wpPostId).toBe(111);
    expect(second.entries[1]!.status).toBe('resolved');
    // Tag lookup was cached, and resolved posts 102..110 were NOT re-fetched.
    expect(fetchedUrlsDay2.some((u) => u.includes('/wp-json/wp/v2/tags'))).toBe(false);
    expect(fetchedUrlsDay2.some((u) => u.includes('req-110'))).toBe(false);
    db.close();
  });

  it('does not advance polyglots_last_scan_at when scan fails and logs error', async () => {
    const db = openDb(':memory:');
    setAppSetting(db, LAST_SCAN_SETTING, '2026-12-01T00:00:00.000Z');
    const badFetch = vi.fn(async () => new Response('boom', { status: 503, statusText: 'Unavailable' })) as unknown as typeof fetch;

    await expect(scanPolyglotsRequests(db, { fetchFn: badFetch, pauseMs: 0, backoffMs: 0 })).rejects.toThrow(/503/);
    expect(getAppSetting(db, LAST_SCAN_SETTING)).toBe('2026-12-01T00:00:00.000Z');

    const log = db.prepare(`SELECT level, category, message FROM system_logs ORDER BY id DESC LIMIT 1`).get() as {
      level: string;
      category: string;
      message: string;
    };
    expect(log.level).toBe('error');
    expect(log.category).toBe('polyglots');
    db.close();
  });

  it('excludes entries older than 1 month when reading from DB', () => {
    const db = openDb(':memory:');
    const now = new Date('2026-12-02T12:00:00.000Z');
    db.prepare(`
      INSERT INTO polyglots_requests (wp_post_id, title, url, published_at, modified_at, status, content_text)
      VALUES
        (1, 'Old', 'https://make.wordpress.org/polyglots/old/', '2026-10-15T10:00:00.000Z', '2026-10-15T10:00:00.000Z', 'open', 'old'),
        (2, 'Recent', 'https://make.wordpress.org/polyglots/recent/', '2026-11-25T10:00:00.000Z', '2026-11-25T10:00:00.000Z', 'open', 'recent')
    `).run();

    const list = listPolyglotsRequests(db, now);
    expect(list.entries.map((e) => e.wpPostId)).toEqual([2]);
    db.close();
  });
});

describe('polyglots HTTP routes', () => {
  const realFetch = globalThis.fetch;
  let server: ReturnType<typeof startServer>;
  let base: string;
  let db: ReturnType<typeof openDb>;

  beforeAll(async () => {
    db = openDb(':memory:');
    server = startServer({ db, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  afterAll(() => {
    server.close();
    db.close();
  });

  it('GET /api/polyglots reads local DB without network calls and handles empty result cleanly', async () => {
    const res = await realFetch(`${base}/api/polyglots`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { entries: unknown[]; lastScanAt: string | null; note: string };
    expect(body).toEqual({ entries: [], lastScanAt: null, note: '' });
  });

  it('POST /api/polyglots/note persists reply template text and rejects non-string input', async () => {
    const sample = `I have reviewed your translations. I have granted you PTE rights.\n\nCheers!`;
    const saveRes = await realFetch(`${base}/api/polyglots/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: sample }),
    });
    expect(saveRes.status).toBe(200);
    expect(await saveRes.json()).toEqual({ ok: true, note: sample });

    const listRes = await realFetch(`${base}/api/polyglots`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { note: string };
    expect(listBody.note).toBe(sample);

    const badRes = await realFetch(`${base}/api/polyglots/note`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 123 }),
    });
    expect(badRes.status).toBe(400);
  });

  it('POST /api/polyglots/scan stores entries and GET /api/polyglots returns them locally', async () => {
    const nowIso = new Date(Date.now() - 60_000).toISOString().slice(0, 19);
    const stubbedFetch = vi.fn(async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith(base)) return realFetch(input, init);
      if (url.includes('/wp-json/wp/v2/tags')) return jsonResponse([{ id: 389 }]);
      if (url.includes('/wp-json/wp/v2/posts')) {
        return jsonResponse([
          {
            id: 9001,
            date_gmt: nowIso,
            modified_gmt: nowIso,
            link: 'https://make.wordpress.org/polyglots/2026/12/02/pte-test/',
            title: { rendered: 'PTE Request for Test Plugin' },
            content: { rendered: '<p>Hello</p>' },
          },
        ]);
      }
      if (url === 'https://make.wordpress.org/polyglots/2026/12/02/pte-test/') {
        return htmlResponse(
          buildPostHtml({
            wpPostId: 9001,
            postState: 'open',
            title: 'PTE Request for Test Plugin',
            author: 'testdev',
            contentHtml: '<p>Please review https://wordpress.org/plugins/test-plugin/</p>',
          }),
        );
      }
      throw new Error(`Unexpected fetch: ${url}`);
    });
    vi.stubGlobal('fetch', stubbedFetch);

    const scanRes = await realFetch(`${base}/api/polyglots/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pauseMs: 0, backoffMs: 0 }),
    });
    expect(scanRes.status).toBe(200);
    const scanBody = (await scanRes.json()) as {
      entries: Array<{ wpPostId: number; status: string; title: string; contentText: string }>;
      lastScanAt: string | null;
    };
    expect(scanBody.entries).toHaveLength(1);
    expect(scanBody.entries[0]!.wpPostId).toBe(9001);
    expect(scanBody.entries[0]!.status).toBe('open');
    expect(scanBody.entries[0]!.contentText).toContain('https://wordpress.org/plugins/test-plugin/');
    expect(scanBody.lastScanAt).not.toBeNull();

    // Unstub remote fetch: GET /api/polyglots must work completely offline.
    vi.unstubAllGlobals();
    const listRes = await realFetch(`${base}/api/polyglots`);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { entries: Array<{ wpPostId: number }> };
    expect(listBody.entries).toHaveLength(1);
    expect(listBody.entries[0]!.wpPostId).toBe(9001);
  });

  it('rejects invalid scan timing options with 400', async () => {
    const res = await realFetch(`${base}/api/polyglots/scan`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pauseMs: -5 }),
    });
    expect(res.status).toBe(400);
  });
});

describe('PolyglotsRequests screen shape', () => {
  const src = readFileSync(new URL('../panel/src/PolyglotsRequests.vue', import.meta.url), 'utf-8');
  const appSrc = readFileSync(new URL('../panel/src/App.vue', import.meta.url), 'utf-8');

  it('displays date, status, title, distinct open/resolved styles, and a detail modal', () => {
    expect(appSrc).toContain("screen: 'polyglots'");
    expect(appSrc).toContain('<PolyglotsRequests');
    expect(src).toContain('Girdi Tarihi');
    expect(src).toContain('Durum');
    expect(src).toContain('Başlık');
    expect(src).toContain('is-open');
    expect(src).toContain('is-resolved');
    expect(src).toContain('role="dialog"');
    expect(src).toContain('<textarea');
    expect(src).toContain('savePolyglotsNote');
    expect(src).not.toContain('v-html');
  });
});

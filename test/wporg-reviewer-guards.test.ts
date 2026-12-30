import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { importProject } from '../src/project/import.ts';
import { exportProject } from '../src/project/export.ts';
import { startServer } from '../src/server/http.ts';
import { fetchQueuePage, parseQueuePage, setTranslationStatus, RefusedError, submitTranslation } from '../src/wporg/reviewer.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

const PAGE = 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/?filters[status]=waiting';
const SET = 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/-set-status/';
const COUNTS = JSON.stringify({
  translated: '1', untranslated: '2', waiting: '3', changesrequested: '0', fuzzy: '0', warnings: '0',
});

afterEach(() => vi.unstubAllGlobals());

const reply = (response: Response): void => {
  vi.stubGlobal('fetch', () => Promise.resolve(response));
};

describe('setTranslationStatus confirmation', () => {
  const call = () => setTranslationStatus(SET, 501, 'current', 'n', 'cookie');

  it.each(['{"ok":true}', '{"success":true}'])('does not accept a bare %s', async (body) => {
    reply(new Response(body, { status: 200 }));
    await expect(call()).rejects.toThrow(/doğrulanamadı/);
  });

  it('accepts the returned row carrying the new status', async () => {
    reply(new Response('<tr class="preview status-current" row="1-501"></tr>', { status: 200 }));
    await expect(call()).resolves.toBe(true);
  });

  it('accepts a well-formed filter-counts header', async () => {
    reply(new Response('', { status: 200, headers: { 'x-glotpress-filter-counts': COUNTS } }));
    await expect(call()).resolves.toBe(true);
  });

  it('rejects a malformed counts header', async () => {
    reply(new Response('', { status: 200, headers: { 'x-glotpress-filter-counts': '{"waiting":"x"}' } }));
    await expect(call()).rejects.toThrow(/doğrulanamadı/);
  });

  it('still detects a login redirect by Location, and still sends X-Requested-With', async () => {
    let sent: Headers | undefined;
    vi.stubGlobal('fetch', (_url: string, init: RequestInit) => {
      sent = new Headers(init.headers);
      return Promise.resolve(
        new Response('', { status: 302, headers: { location: 'https://login.wordpress.org/?x', 'x-glotpress-filter-counts': COUNTS } }),
      );
    });
    await expect(call()).rejects.toThrow();
    expect(sent?.get('x-requested-with')).toBe('XMLHttpRequest');
  });

  it('refuses a set-status URL off translate.wordpress.org before sending the cookie', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    await expect(
      setTranslationStatus('https://evil.example/-set-status/', 1, 'current', 'n', 'secret'),
    ).rejects.toThrow(/translate\.wordpress\.org/);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('URLs read from the page', () => {
  const rowHtml = `<table><tr class="preview status-waiting" row="1-2"><td class="original"><span class="original-text">a</span></td><td class="translation"><span class="translation-text">b</span></td></tr></table>`;

  it('resolves JSON escapes in set_status_url', () => {
    const html = `<script>var o = {"set_status_url":"https:\\/\\/translate.wordpress.org\\/projects\\/wp-plugins\\/sample\\/dev\\/tr\\/default\\/-set-status\\/"};</script>${rowHtml}`;
    expect(parseQueuePage(html, PAGE).setStatusUrl).toBe(SET);

    const relative = `<script>x = {set_status_url: '\\/projects\\/wp-plugins\\/sample\\/dev\\/tr\\/default\\/-set-status\\/'}</script>${rowHtml}`;
    expect(parseQueuePage(relative, PAGE).setStatusUrl).toBe(SET);
  });

  it('refuses a set_status_url pointing elsewhere', () => {
    const html = `<script>var o = {"set_status_url":"https:\\/\\/evil.example\\/-set-status\\/"};</script>${rowHtml}`;
    expect(() => parseQueuePage(html, PAGE)).toThrow(/translate\.wordpress\.org/);
  });

  it('refuses a next-page link pointing elsewhere', () => {
    const html = `${rowHtml}<div class="paging"><a class="next" href="https://evil.example/?page=2">&rarr;</a></div>`;
    expect(() => parseQueuePage(html, PAGE)).toThrow(/Sonraki sayfa/);
  });

  it('refuses to fetch a queue page off the site with the cookie', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    await expect(fetchQueuePage('https://evil.example/q', 'secret')).rejects.toThrow();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('exporting a selection', () => {
  const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
    headers: {},
    units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
  });

  const setup = () => {
    const db = openDb(':memory:');
    const id = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/q/dev', translateUrl: 'https://translate.wordpress.org/projects/wp-plugins/q/dev/tr/default/' },
      catalogue([
        { msgid: 'Approved', msgstr: 'Onaylı' },
        { msgid: 'Review', msgstr: 'İnceleme' },
        { msgid: 'Blocked', msgstr: 'Engelli' },
        { msgid: '%d item', msgidPlural: '%d items', msgstr: '%d öğe', msgstrPlural: '' },
      ]),
    );
    const ids = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ? ORDER BY ordinal`).all(id) as { id: number }[]).map((r) => r.id);
    db.prepare(`UPDATE translation_units SET state = 'ok' WHERE id IN (?, ?, ?)`).run(ids[0], ids[2], ids[3]);
    db.prepare(`UPDATE translation_units SET state = 'review' WHERE id = ?`).run(ids[1]);
    db.prepare(`UPDATE translation_units SET blocked = 1 WHERE id = ?`).run(ids[2]);
    return { db, id, ids };
  };

  it('writes only ok, unblocked, complete units and counts the rest as withheld', () => {
    const { db, id, ids } = setup();
    const result = exportProject(db, id, { unitIds: ids });

    expect(result.exported).toBe(1);
    expect(result.withheld).toBe(3);
    expect(result.po.toString()).toContain('Onaylı');
    expect(result.po.toString()).not.toContain('İnceleme');
  });

  it('has no switch left to export unapproved rows', () => {
    const { db, id, ids } = setup();
    const result = exportProject(db, id, { unitIds: [ids[1]!], onlyOk: false } as never);

    expect(result.exported).toBe(0);
  });
});

describe('the publish route', () => {
  it('says how many selected rows were withheld because they are not approved', async () => {
    const db = openDb(':memory:');
    setAppSetting(db, 'wporg_cookie', 'real');
    const id = importProject(
      db,
      { family: 'plugin', projectPath: 'wp-plugins/q/dev', translateUrl: 'https://translate.wordpress.org/projects/wp-plugins/q/dev/tr/default/' },
      { headers: {}, units: [
        { ordinal: 0, msgid: 'A', msgstr: 'a' },
        { ordinal: 1, msgid: 'B', msgstr: 'b' },
      ] as TranslationUnit[] },
    );
    const ids = (db.prepare(`SELECT id FROM translation_units WHERE project_id = ? ORDER BY ordinal`).all(id) as { id: number }[]).map((r) => r.id);
    db.prepare(`UPDATE translation_units SET state = 'ok' WHERE id = ?`).run(ids[0]);
    db.prepare(`UPDATE translation_units SET state = 'review' WHERE id = ?`).run(ids[1]);

    const server = startServer({ db, port: 0 });
    await new Promise((resolve) => server.once('listening', resolve));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const real = globalThis.fetch;
    vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) =>
      String(input).startsWith(base)
        ? real(input, init)
        : Promise.resolve(
            init?.method === 'POST'
              ? new Response('<div class="notice notice-success">1 imported</div>', { status: 200 })
              : new Response('<input name="_gp_route_nonce" value="n" />', { status: 200 }),
          ),
    );
    try {
      const res = await real(`${base}/api/projects/${id}/publish`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      const body = (await res.json()) as { message: string; withheld: number };
      expect(body.withheld).toBe(1);
      expect(body.message).toContain('1 imported');
      expect(body.message).toMatch(/2 satırdan 1 tanesi onaylı olmadığı/);
    } finally {
      server.close();
    }
  });
});

describe('a refusal is told apart from an unknown outcome', () => {
  const approve = () => setTranslationStatus(SET, 501, 'current', 'n', 'cookie');
  const save = () => submitTranslation(SET, 7, 'x', 'n', 'cookie');

  it.each([approve, save])('raises RefusedError for a 4xx and a login redirect', async (call) => {
    reply(new Response('no', { status: 403 }));
    await expect(call()).rejects.toBeInstanceOf(RefusedError);
    reply(new Response(null, { status: 302, headers: { location: 'https://login.wordpress.org/?x' } }));
    await expect(call()).rejects.toBeInstanceOf(RefusedError);
  });

  it.each([approve, save])('does not for a 5xx or an unreadable 200', async (call) => {
    for (const status of [500, 200]) {
      reply(new Response('?', { status }));
      await expect(call()).rejects.not.toBeInstanceOf(RefusedError);
    }
  });
});

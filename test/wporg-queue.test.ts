import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { parseWaitingProjects, parseSubProjectTargets, scanQueueTargets } from '../src/wporg/scanner.ts';
import { parseQueuePage, setTranslationStatus } from '../src/wporg/reviewer.ts';
import { queueWorkerManager } from '../src/wporg/queueWorker.ts';

describe('WordPress.org Queue Scanner & Reviewer', () => {
  let db: Db;

  beforeEach(() => {
    db = openDb(':memory:');
    if (queueWorkerManager.getState().running) {
      queueWorkerManager.stop();
    }
  });

  describe('Scanner HTML parsing', () => {
    it('parses waiting projects list from HTML', () => {
      const html = `
        <div id="projects">
          <div class="project project-wp-plugins percent-0">
            <div class="project-name">
              <h4><a href="/locale/tr/default/wp-plugins/sample-plugin/">Sample Plugin</a></h4>
            </div>
            <div class="project-status-waiting">
              <span class="project-status-value">25</span>
            </div>
          </div>
          <div class="project project-wp-plugins percent-50">
            <div class="project-name">
              <h4><a href="/locale/tr/default/wp-plugins/zero-plugin/">Zero Plugin</a></h4>
            </div>
            <div class="project-status-waiting">
              <span class="project-status-value">0</span>
            </div>
          </div>
        </div>
      `;

      const list = parseWaitingProjects(html, 'plugin');
      expect(list).toHaveLength(2);
      expect(list[0]).toEqual({
        family: 'plugin',
        slug: 'sample-plugin',
        name: 'Sample Plugin',
        waitingCount: 25,
        url: 'https://translate.wordpress.org/locale/tr/default/wp-plugins/sample-plugin/',
      });
      expect(list[1]!.waitingCount).toBe(0);
    });

    it('parses sub-project targets and balances trunk vs released pairs', () => {
      const html = `
        <table class="locale-sub-projects">
          <tbody>
            <tr>
              <td class="set-name">
                <a href="/projects/wp-plugins/sample/stable/tr/default/">Stable</a>
              </td>
              <td class="stats fuzzy"><a href="#">2</a></td>
              <td class="stats waiting"><a href="#">10</a></td>
            </tr>
            <tr>
              <td class="set-name">
                <a href="/projects/wp-plugins/sample/dev/tr/default/">Dev</a>
              </td>
              <td class="stats fuzzy"><a href="#">0</a></td>
              <td class="stats waiting"><a href="#">5</a></td>
            </tr>
            <tr>
              <td class="set-name">
                <a href="/projects/wp-plugins/sample/stable-readme/tr/default/">Stable Readme</a>
              </td>
              <td class="stats fuzzy"><a href="#">0</a></td>
              <td class="stats waiting"><a href="#">0</a></td>
            </tr>
          </tbody>
        </table>
      `;

      const targets = parseSubProjectTargets(html, 'plugin', 'sample', 'Sample');
      // Stable has 10+2=12, Dev has 5+0=5 -> Stable is chosen.
      // Stable has waiting=10, fuzzy=2 -> 2 targets (waiting and fuzzy).
      expect(targets).toHaveLength(2);
      expect(targets[0]!.subProject).toBe('stable');
      expect(targets[0]!.status).toBe('waiting');
      expect(targets[0]!.count).toBe(10);
      expect(targets[1]!.status).toBe('fuzzy');
      expect(targets[1]!.count).toBe(2);
    });

    it('parses theme sub-projects without dev/stable split', () => {
      const html = `
        <table>
          <tbody>
            <tr>
              <td class="set-name"><a href="/projects/wp-themes/my-theme/tr/default/">My Theme</a></td>
              <td class="stats fuzzy"><a href="#">3</a></td>
              <td class="stats waiting"><a href="#">7</a></td>
            </tr>
          </tbody>
        </table>
      `;

      const targets = parseSubProjectTargets(html, 'theme', 'my-theme', 'My Theme');
      expect(targets).toHaveLength(2);
      expect(targets[0]!.status).toBe('waiting');
      expect(targets[0]!.count).toBe(7);
      expect(targets[0]!.projectPath).toBe('wp-themes/my-theme');
      expect(targets[1]!.status).toBe('fuzzy');
      expect(targets[1]!.count).toBe(3);
    });
  });

  describe('Reviewer page parsing and action execution', () => {
    it('parses queue rows, text cleanups, nonces and next page link', () => {
      const html = `
        <script>var gp_editor_options = {"set_status_url":"/projects/wp-plugins/sample/dev/tr/default/-set-status/"};</script>
        <table id="translations">
          <tr class="preview status-waiting" row="101-501">
            <td class="original">
              <span class="original-text">Save <span class="glossary-word">settings</span></span>
              <div class="original-tags"><span class="context bubble">admin menu</span></div>
            </td>
            <td class="translation foreign-text">
              <span class="translation-text">Ayarları kaydet</span>
            </td>
            <td>
              <button class="inline-action-approve" data-nonce="nonce_app_123">+</button>
              <button class="inline-action-reject" data-nonce="nonce_rej_456">-</button>
            </td>
          </tr>
        </table>
        <div class="paging">
          <a class="next" href="?page=2">&rarr;</a>
        </div>
      `;

      const page = parseQueuePage(html, 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/?filters[status]=waiting');

      expect(page.setStatusUrl).toBe('https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/-set-status/');
      // No $gp_editor_options on the page: the save address is the page without its query.
      expect(page.saveUrl).toBe('https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
      expect(page.nextPageUrl).toBe('https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/?page=2');
      expect(page.rows).toHaveLength(1);

      const row = page.rows[0]!;
      expect(row.rowId).toBe('101-501');
      expect(row.originalId).toBe(101);
      expect(row.translationId).toBe(501);
      expect(row.source).toBe('Save settings');
      expect(row.translation).toBe('Ayarları kaydet');
      expect(row.context).toBe('admin menu');
      expect(row.status).toBe('waiting');
      expect(row.approveNonce).toBe('nonce_app_123');
      expect(row.rejectNonce).toBe('nonce_rej_456');
    });

    it('decodes numeric HTML entities (&#038;) in pagination next link and handles href before class', () => {
      const html = `
        <table id="translations">
          <tr class="preview status-current" row="102-502">
            <td class="original"><span class="original-text">Test</span></td>
            <td class="translation"><span class="translation-text">Test</span></td>
          </tr>
        </table>
        <div class="paging">
          <a href="?filters%5Bstatus%5D=waiting&#038;page=2" class="next">&rarr;</a>
        </div>
      `;
      const page = parseQueuePage(html, 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
      expect(page.nextPageUrl).toBe('https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/?filters%5Bstatus%5D=waiting&page=2');
      expect(page.rows[0]?.status).toBe('current');
    });

    it('extracts nonces when data-nonce attribute precedes class attribute', () => {
      const html = `
        <table id="translations">
          <tr class="preview status-waiting" row="103-503">
            <td class="original"><span class="original-text">Submit</span></td>
            <td class="translation"><span class="translation-text">Gönder</span></td>
            <td>
              <button data-nonce="rev_app_789" class="inline-action-approve">+</button>
              <button data-nonce="rev_rej_012" class="inline-action-reject">-</button>
            </td>
          </tr>
        </table>
      `;
      const page = parseQueuePage(html, 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
      expect(page.rows[0]?.approveNonce).toBe('rev_app_789');
      expect(page.rows[0]?.rejectNonce).toBe('rev_rej_012');
    });

    it('preserves full text when GlotPress inserts nested glossary-word spans', () => {
      const html = `
        <table id="translations">
          <tr class="preview status-waiting" row="104-504">
            <td class="original">
              <span class="original-text">FAQ groups as an <span class="glossary-word" data-translations="[{&quot;translation&quot;:&quot;akordeon&quot;}]">accordion</span> or open list for your theme.</span>
              <div class="original-tags"><span class="priority bubble">Priority: high</span></div>
            </td>
            <td class="translation">
              <span class="translation-text">Temanız için bir akordeon veya açık liste olarak SSS grupları.</span>
            </td>
          </tr>
        </table>
      `;
      const page = parseQueuePage(html, 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
      expect(page.rows[0]?.source).toBe('FAQ groups as an accordion or open list for your theme.');
      expect(page.rows[0]?.translation).toBe('Temanız için bir akordeon veya açık liste olarak SSS grupları.');
    });

    it('handles deeply nested formatting tags inside glossary spans with Cheerio', () => {
      const html = `
        <table id="translations">
          <tr class="preview status-waiting" row="105-505">
            <td class="original">
              <span class="original-text">Please visit <a href="https://wordpress.org"><strong>WordPress</strong></a> <span class="glossary-word">documentation</span>.</span>
            </td>
            <td class="translation">
              <span class="translation-text">Lütfen <a href="https://wordpress.org"><strong>WordPress</strong></a> <span class="glossary-word">belgelerini</span> ziyaret edin.</span>
            </td>
          </tr>
        </table>
      `;
      const page = parseQueuePage(html, 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
      expect(page.rows[0]?.source).toBe('Please visit WordPress documentation.');
      expect(page.rows[0]?.translation).toBe('Lütfen WordPress belgelerini ziyaret edin.');
    });

    it('sends set-status POST request with proper nonce and payload', async () => {
      let postedBody = '';
      vi.stubGlobal('fetch', (_url: string | URL, init?: RequestInit) => {
        postedBody = String(init?.body);
        // GlotPress answers with the updated row; a bare {"ok":true} is not accepted.
        return Promise.resolve(
          new Response('<tr class="preview status-current" row="101-501"></tr>', { status: 200 }),
        );
      });

      const ok = await setTranslationStatus(
        'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/-set-status/',
        501,
        'current',
        'nonce_app_123',
        'wporg_cookie_val',
      );

      expect(ok).toBe(true);
      expect(postedBody).toContain('translation_id=501');
      expect(postedBody).toContain('status=current');
      expect(postedBody).toContain('_gp_route_nonce=nonce_app_123');
    });
  });

  describe('QueueWorkerManager lifecycle', () => {
    it('throws if wporg cookie is not set in app_settings', () => {
      setAppSetting(db, 'wporg_cookie', '');
      expect(() => queueWorkerManager.start(db)).toThrow(/oturum çerezi/);
    });

    it('initializes state and allows stopping', () => {
      setAppSetting(db, 'wporg_cookie', 'test_cookie');
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('<html><body></body></html>', { status: 200 })));

      const state = queueWorkerManager.start(db, { mode: 'dry_run' });
      expect(state.running).toBe(true);
      expect(state.phase).toBe('scanning');
      expect(state.mode).toBe('dry_run');

      const stopped = queueWorkerManager.stop();
      expect(stopped.running).toBe(false);
      expect(stopped.phase).toBe('stopped');
    });
  });

  describe('scanQueueTargets', () => {
    it('scans queue targets and handles HTTP failures', async () => {
      vi.stubGlobal('fetch', (url: string | URL) => {
        const urlStr = String(url);
        if (urlStr.includes('fail')) {
          return Promise.resolve(new Response('Forbidden', { status: 403 }));
        }
        if (urlStr.includes('wp-plugins/?filter=')) {
          return Promise.resolve(
            new Response(
              `<table><tr>
                <td><a href="/projects/wp-plugins/sample/dev/tr/default/">Sample Plugin</a></td>
                <td><a href="#">(5)</a></td>
              </tr></table>`,
              { status: 200 },
            ),
          );
        }
        // Subproject detail
        return Promise.resolve(
          new Response(
            `<table class="gp-table">
              <tr>
                <td class="stats waiting"><a href="/projects/wp-plugins/sample/dev/tr/default/">5</a></td>
              </tr>
            </table>`,
            { status: 200 },
          ),
        );
      });

      const targets = await scanQueueTargets({
        cookie: 'test_cookie',
        family: 'plugin',
      });
      expect(Array.isArray(targets)).toBe(true);

      await expect(
        scanQueueTargets({
          cookie: 'test_cookie',
          family: 'plugin',
          signal: undefined,
        }),
      ).resolves.toBeDefined();

      // Test HTTP failure
      vi.stubGlobal('fetch', () => Promise.resolve(new Response('Server Error', { status: 500 })));
      await expect(
        scanQueueTargets({
          cookie: 'test_cookie',
          family: 'plugin',
        }),
      ).rejects.toThrow(/bekleme listesi alınamadı/);
    });

    it.each([
      ['plugin', 'wporg-completion-plugin.html'],
      ['patterns', 'wporg-patterns-locale.html'],
      ['theme', 'wporg-theme-locale.html'],
    ] as const)('reads the recorded %s project page as readable', async (family, fixture) => {
      const segment = { plugin: 'wp-plugins', theme: 'wp-themes', patterns: 'patterns' }[family];
      const listing = `<div class="project"><div class="project-name"><a href="/locale/tr/default/${segment}/x/">x</a></div></div>`;
      const page = readFileSync(new URL(`./fixtures/${fixture}`, import.meta.url), 'utf-8');
      vi.stubGlobal('fetch', (url: string | URL) =>
        Promise.resolve(new Response(String(url).includes('?filter=') ? listing : page, { status: 200 })),
      );
      const unread: string[] = [];
      await scanQueueTargets({ cookie: 'c', family, onUnread: (project) => unread.push(project) });
      expect(unread).toEqual([]);
    });

    it.each([[404, []], [500, ['wp-themes/x']]] as const)('takes a project page answering %i as unread: %j', async (status, expected) => {
      const listing = `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-themes/x/">x</a></div></div>`;
      vi.stubGlobal('fetch', (url: string | URL) =>
        Promise.resolve(String(url).includes('?filter=') ? new Response(listing) : new Response('', { status })),
      );
      const unread: string[] = [];
      await scanQueueTargets({ cookie: 'c', family: 'theme', onUnread: (project) => unread.push(project) });
      expect(unread).toEqual(expected);
    });

    it('never sends the session cookie to a listing link outside translate.wordpress.org', async () => {
      const link = (href: string, slug: string) =>
        `<div class="project"><div class="project-name"><a href="${href}">${slug}</a></div>
         <div class="project-status-waiting"><span class="project-status-value">3</span></div></div>`;
      const listing = [
        link('/locale/tr/default/wp-plugins/good/', 'good'),
        link('https://evil.example/locale/tr/default/wp-plugins/bad-abs/', 'bad-abs'),
        link('//evil.example/locale/tr/default/wp-plugins/bad-proto/', 'bad-proto'),
        link('https://translate.wordpress.org.evil.example/locale/tr/default/wp-plugins/bad-suffix/', 'bad-suffix'),
      ].join('');
      const fetched: string[] = [];
      vi.stubGlobal('fetch', (url: string | URL) => {
        fetched.push(String(url));
        return Promise.resolve(
          new Response(
            String(url).includes('?filter=')
              ? listing
              : '<table><tr><td class="set-name"><a href="/projects/wp-plugins/good/dev/tr/default/">Dev</a></td><td class="stats fuzzy">0</td><td class="stats waiting">0</td></tr></table>',
            { status: 200 },
          ),
        );
      });
      const logs: { level: string; text: string }[] = [];

      await scanQueueTargets({
        cookie: 'secret',
        family: 'plugin',
        onLog: (level, text) => logs.push({ level, text }),
      });

      expect(fetched.every((u) => new URL(u).origin === 'https://translate.wordpress.org')).toBe(true);
      expect(fetched.some((u) => u.includes('/good/'))).toBe(true);
      expect(fetched.some((u) => u.includes('bad-'))).toBe(false);
      expect(logs.filter((l) => l.level === 'warn' && /atlandı/.test(l.text))).toHaveLength(3);
    });

    it('parseWaitingProjects drops off-origin links', () => {
      const html = `<div class="project"><div class="project-name"><a href="https://evil.example/locale/tr/default/wp-plugins/x/">x</a></div></div>`;
      const skipped: string[] = [];
      expect(parseWaitingProjects(html, 'plugin', (href) => skipped.push(href))).toEqual([]);
      expect(skipped).toHaveLength(1);
    });
  });
});

describe('the save address and nonce of a queue page', () => {
  const pageUrl = 'https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/?filters[status]=waiting';
  const row = `<table><tr class="preview status-waiting" row="7-9">
    <td class="original"><span class="original-text">Save</span></td>
    <td class="translation"><span class="translation-text">Kaydet</span></td></tr>
    <tr class="editor" row="7-9"><td>
      <button class="button ok" data-status="waiting" data-nonce="as_waiting">Save as waiting</button>
      <button class="translation-actions__save" data-nonce="save_nonce">Save</button></td></tr>
    <tr class="editor" row="8-10"><td><button class="translation-actions__save" data-nonce="other">Save</button></td></tr></table>`;

  it('reads url from $gp_editor_options and the save nonce from the row\'s own editor', async () => {
    const { parseQueuePage } = await import('../src/wporg/reviewer.ts');
    const options = `<script>var $gp_editor_options = {"can_approve":"1","url":"https:\\/\\/translate.wordpress.org\\/projects\\/wp-plugins\\/sample\\/dev\\/tr\\/default\\/","set_status_url":"https:\\/\\/translate.wordpress.org\\/projects\\/wp-plugins\\/sample\\/dev\\/tr\\/default\\/-set-status\\/"};</script>`;
    const page = parseQueuePage(options + row, pageUrl);
    expect(page.saveUrl).toBe('https://translate.wordpress.org/projects/wp-plugins/sample/dev/tr/default/');
    expect(page.rows[0]?.saveNonce).toBe('save_nonce');
  });

  it('refuses a save address outside translate.wordpress.org', async () => {
    const { parseQueuePage } = await import('../src/wporg/reviewer.ts');
    const options = `<script>var $gp_editor_options = {"url":"https:\\/\\/evil.example\\/x\\/"};</script>`;
    expect(() => parseQueuePage(options + row, pageUrl)).toThrow();
  });
});

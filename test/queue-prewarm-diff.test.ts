/**
 * The look-ahead may only change timing: for the same live rows and the same
 * model answers, a run with it and a run without it decide the same, on the same
 * basis, with the same proposals, and send the same requests.
 *
 * The model is a function of the source, the context and the project's style
 * guide, so asking in another order cannot change an answer. No row list is
 * longer than one request, so a run's own order of asking is fixed too.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { setAppSetting } from '../src/db/appSettings.ts';
import { listSystemLogs } from '../src/db/logs.ts';
import { rememberTranslations } from '../src/ai/translationMemory.ts';
import { styleGuideFor } from '../src/server/tags.ts';
import { listQueueActions } from '../src/wporg/queueActions.ts';
import { queueWorkerManager } from '../src/wporg/queueWorker.ts';
import type { RequestItem, ResponseItem, TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

interface Row {
  id: number;
  source: string;
  plural?: string;
  context?: string;
  translation: string;
}

interface Target {
  /** Which of three style guides the project has; two targets may share one. */
  style: number;
  /** What the look-ahead reads (rows may since have vanished or appeared). */
  earlier: Row[];
  /** What the walk finds. */
  live: Row[];
}

interface Seeded {
  source: string;
  plural?: string;
  /** A target's style for an exact-rules row, or undefined for a row given under other rules. */
  style?: number;
  answer: string;
}

interface World {
  targets: Target[];
  memory: Seeded[];
  seed: number;
}

/** Small seeded generator (mulberry32). */
const random = (seed: number): (() => number) => {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const hash = (text: string): number => {
  let h = 2166136261;
  for (const c of text) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return h >>> 0;
};

const SOURCES: { source: string; plural?: string; context?: string }[] = [
  { source: 'Save' },
  { source: 'Open' },
  { source: 'Open', context: 'verb' },
  { source: 'Say "hi"' },
  { source: 'Count %s' },
  { source: '%s file', plural: '%s files' },
  { source: 'Close' },
];

const worldFor = (seed: number): World => {
  const next = random(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(next() * list.length)]!;
  let id = 0;
  const makeRow = (only?: { source: string }): Row => {
    const { source, plural, context }: (typeof SOURCES)[number] = only ?? pick(SOURCES);
    const translation = pick([`TR ${source}`, `TR ${source}`, `Alt ${source}`, `Eski ${source}`, 'Başka']);
    return {
      id: ++id,
      source,
      ...(plural ? { plural } : {}),
      ...(context ? { context } : {}),
      translation,
    };
  };
  const targets = Array.from({ length: 2 + Math.floor(next() * 4) }, (): Target => {
    const rows = Array.from({ length: 1 + Math.floor(next() * 5) }, () => makeRow());
    // Rows that vanish or appear have sources of their own: see "order of asking" below.
    const passing = (): Row[] => (next() < 0.3 ? [makeRow({ source: `Passing ${id}` })] : []);
    return {
      style: Math.floor(next() * 3),
      earlier: [...rows, ...passing()],
      live: [...rows, ...passing()],
    };
  });
  const memory = Array.from({ length: Math.floor(next() * 6) }, (): Seeded => {
    const { source, plural } = pick(SOURCES);
    return {
      source,
      ...(plural ? { plural } : {}),
      ...(next() < 0.5 ? { style: Math.floor(next() * 3) } : {}),
      answer: pick([`TR ${source}`, `Alt ${source}`, `Eski ${source}`]),
    };
  });
  return { targets, memory, seed };
};

/** The model's answer, or undefined when it leaves the string out. */
const reply = (seed: number, item: RequestItem, styleGuide: string): ResponseItem | undefined => {
  const kind = hash(`${seed}|${item.s}|${item.c ?? ''}|${styleGuide}`) % 10;
  if (kind === 0) return undefined;
  // Refused by the checks: nothing at all.
  if (kind === 1) return { i: item.i, t: '' };
  const word = kind < 6 ? 'TR' : 'Alt';
  // Some answers echo the payload's escaped quotes back.
  const echo = (text: string): string => (kind % 2 === 0 ? text.replaceAll('"', '\\"') : text);
  return {
    i: item.i,
    t: echo(`${word} ${item.s}`),
    ...(item.p ? { tp: echo(`${word} ${item.p}`) } : {}),
  };
};

const escape = (text: string): string => text.replaceAll('"', '&quot;');

const queuePage = (rows: Row[]): string =>
  `<table>${rows
    .map((r) => {
      const at = `${r.id + 1000}-${r.id}`;
      const original = r.plural
        ? `<ul><li class="original-text">${escape(r.source)}</li><li class="original-text">${escape(r.plural)}</li></ul>`
        : `<span class="original-text">${escape(r.source)}</span>`;
      const context = r.context ? `<span class="context bubble">${r.context}</span>` : '';
      return `<tr class="preview status-waiting" row="${at}">
        <td class="original">${context}${original}</td>
        <td class="translation"><span class="translation-text">${escape(r.translation)}</span></td>
        <td><button class="approve" data-nonce="a${r.id}">+</button><button class="reject" data-nonce="r${r.id}">-</button></td></tr>
      <tr class="editor" row="${at}"><td><button class="translation-actions__save" data-nonce="s${r.id}">Save</button></td></tr>`;
    })
    .join('')}</table>`;

/** What the worlds actually exercised. */
const seen = new Map<string, number>();
const count = (feature: string, when: unknown = true): void => {
  if (when) seen.set(feature, (seen.get(feature) ?? 0) + 1);
};

const stubSite = (world: World, lookAhead: boolean, posts: string[]): void => {
  const gone = new Set<number>();
  const fetches = new Map<number, number>();
  vi.stubGlobal('fetch', (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const answer = (text: string): Promise<Response> => Promise.resolve(new Response(text));
    if (init?.method === 'POST') {
      const body = new URLSearchParams(String(init.body));
      posts.push(body.toString());
      const status = body.get('status');
      if (status) {
        gone.add(Number(body.get('translation_id')));
        return answer(`<tr class="preview status-${status}" row="1-${body.get('translation_id')}"></tr>`);
      }
      const original = body.get('original_id')!;
      gone.add(Number(original) - 1000);
      return answer(JSON.stringify({ [original]: '<tr class="preview status-current" row="1-9"></tr>' }));
    }
    if (url.includes('strings-waiting-and-fuzzy')) {
      return answer(
        world.targets
          .map((_, i) => `<div class="project"><div class="project-name"><a href="/locale/tr/default/wp-plugins/p${i}/">p${i}</a></div></div>`)
          .join(''),
      );
    }
    const locale = /\/locale\/tr\/default\/wp-plugins\/(p\d+)\//.exec(url);
    if (locale) {
      return answer(`<table><tr><td class="set-name"><a href="/projects/wp-plugins/${locale[1]}/dev/tr/default/">Dev</a></td>
        <td class="stats fuzzy">0</td><td class="stats waiting">2</td></tr></table>`);
    }
    if (new URL(url).searchParams.has('filters[original_id]')) return answer(queuePage([]));
    const index = Number(/\/wp-plugins\/p(\d+)\//.exec(url)![1]);
    const n = (fetches.get(index) ?? 0) + 1;
    fetches.set(index, n);
    const target = world.targets[index]!;
    const rows = lookAhead && n === 1 ? target.earlier : target.live;
    return answer(queuePage(rows.filter((r) => !gone.has(r.id))));
  });
};

const setUp = (world: World): Db => {
  const db = openDb(':memory:');
  setAppSetting(db, 'wporg_cookie', 'real_cookie');
  db.exec(`UPDATE ai_agents SET command = '/nonexistent/' || id`);
  db.prepare(`UPDATE ai_agents SET lanes = 5 WHERE id = 'claude'`).run();
  const tags = [0, 1, 2].map((style) => {
    const tag = Number(db.prepare(`INSERT INTO tags (name) VALUES (?)`).run(`style${style}`).lastInsertRowid);
    db.prepare(`INSERT INTO style_rules (tag_id, body) VALUES (?, ?)`).run(tag, `Guide ${style}`);
    return tag;
  });
  const ids = world.targets.map((target, i) => {
    const path = `wp-plugins/p${i}/dev`;
    const id = Number(
      db
        .prepare(`INSERT INTO projects (family, project_path, translate_url) VALUES ('plugin', ?, ?)`)
        .run(path, `https://translate.wordpress.org/projects/${path}/tr/default/`).lastInsertRowid,
    );
    db.prepare(`INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)`).run(id, tags[target.style]!);
    return id;
  });
  world.memory.forEach((row, at) => {
    const project = world.targets.findIndex((t) => t.style === row.style);
    const styleGuide = project >= 0 ? styleGuideFor(db, ids[project]!) : `other ${at}`;
    const item: RequestItem = { i: 0, s: row.source, ...(row.plural ? { p: row.plural } : {}) };
    rememberTranslations(
      db,
      [item],
      [{ i: 0, t: row.answer, ...(row.plural ? { tp: row.answer } : {}) }],
      { context: { styleGuide, terms: [] }, provider: 'claude', model: 'm' },
    );
  });
  return db;
};

const run = async (world: World, lookAhead: boolean, options: { autoReject: boolean; autoUpdate: boolean }) => {
  const db = setUp(world);
  const posts: string[] = [];
  stubSite(world, lookAhead, posts);
  const provider: TranslationProvider = {
    name: 'claude',
    translate: (request: TranslationRequest) =>
      Promise.resolve(
        request.items.flatMap((item) => {
          const answer = reply(world.seed, item, request.context.styleGuide);
          guides.add(request.context.styleGuide);
          count('missing', !answer);
          count('refused', answer && !answer.t);
          count('escaped quote', answer?.t.includes('\\"'));
          count('plural', item.p);
          count('context', item.c);
          return answer ?? [];
        }),
      ),
  };
  queueWorkerManager.start(
    db,
    { engine: 'claude', model: 'm', family: 'plugin', mode: 'apply', pauseMs: 0, staggerMs: 0, lookAhead, ...options },
    provider,
  );
  await queueWorkerManager.whenIdle();
  const state = queueWorkerManager.getState();
  const result = {
    phase: state.phase,
    audit: listQueueActions(db, { limit: 500 })
      .rows.map((r) => ({
        id: r.translationId,
        action: r.action,
        verdict: r.verdict,
        basis: r.basis,
        reason: r.reason,
        proposal: r.proposal,
      }))
      .sort((a, b) => a.id - b.id),
    posts,
    proposals: listSystemLogs(db, { category: 'propose', level: 'info', limit: 500 })
      .entries.map((e) => {
        const d = JSON.parse(e.details!) as { unitId: number; origin: string; result: string };
        return `${d.unitId} ${d.origin} ${d.result}`;
      })
      .sort(),
  };
  count(
    'memory answer',
    result.proposals.some((p) => p.includes(' memory ')),
  );
  vi.unstubAllGlobals();
  db.close();
  return result;
};

const guides = new Set<string>();

afterEach(async () => {
  queueWorkerManager.stop();
  await queueWorkerManager.whenIdle();
  vi.unstubAllGlobals();
});

describe('a run with the look-ahead against one without', () => {
  it.each([
    ['autoReject', { autoReject: true, autoUpdate: false }],
    ['autoUpdate', { autoReject: false, autoUpdate: true }],
  ])('decides, proposes and sends the same with %s', async (_name, options) => {
    const different: string[] = [];
    seen.clear();
    guides.clear();
    for (let seed = 1; seed <= 60; seed++) {
      const world = worldFor(seed);
      count('agreement or exact memory', world.memory.length > 0);
      count('exact-rules row', world.memory.some((row) => row.style !== undefined));
      count(
        'conflicting rows',
        world.memory.some((a) => world.memory.some((b) => a.source === b.source && a.answer !== b.answer)),
      );
      count('vanished', world.targets.some((t) => t.earlier.some((r) => !t.live.includes(r))));
      count('appeared', world.targets.some((t) => t.live.some((r) => !t.earlier.includes(r))));
      const without = await run(world, false, options);
      const ahead = await run(world, true, options);
      expect(without.phase, `seed ${seed}`).toBe('done');
      if (JSON.stringify(ahead) === JSON.stringify(without)) continue;
      const rows = (result: typeof without): string[] => [
        ...result.audit.map((row) => JSON.stringify(row)),
        ...result.posts,
        ...result.proposals,
      ];
      const [a, b] = [rows(without), rows(ahead)];
      different.push(
        `seed ${seed}\n  without: ${a.filter((r) => !b.includes(r)).join('\n    ')}\n  ahead: ${b.filter((r) => !a.includes(r)).join('\n    ')}`,
      );
    }
    expect(different).toEqual([]);
    for (const feature of [
      'agreement or exact memory', 'exact-rules row', 'conflicting rows', 'memory answer', 'refused',
      'missing', 'escaped quote', 'plural', 'context', 'vanished', 'appeared',
    ]) {
      expect(seen.get(feature) ?? 0, feature).toBeGreaterThan(0);
    }
    expect(guides.size).toBeGreaterThan(1);
  }, 60_000);
});

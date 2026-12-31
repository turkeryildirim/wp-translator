import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { binaryFor, updateAiAgent } from '../src/db/aiSettings.ts';
import { importProject } from '../src/project/import.ts';
import { startTranslation, translateProgress } from '../src/server/translate.ts';
import { buildPrompt, developerNote, MAX_NOTE, PROMPT_TEMPLATE } from '../src/translate/prompt.ts';
import { reconcile } from '../src/translate/opencode.ts';
import { invokeClaude } from '../src/translate/claude.ts';
import { invokeCodex } from '../src/translate/codex.ts';
import { invokeAgy } from '../src/translate/agy.ts';
import { invokeOpencode } from '../src/translate/opencode.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider, TranslationRequest } from '../src/translate/types.ts';

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
});

const stub = (): TranslationProvider & { calls: TranslationRequest[] } => {
  const calls: TranslationRequest[] = [];
  return {
    name: 'stub',
    calls,
    translate(request) {
      calls.push(request);
      return Promise.resolve(request.items.map((item) => ({ i: item.i, t: `TR:${item.s}` })));
    },
  };
};

const settled = () =>
  new Promise<void>((resolve) => {
    const tick = () => (translateProgress().running ? setTimeout(tick, 5) : resolve());
    tick();
  });

let db: Db;

beforeEach(() => {
  db = openDb(':memory:');
});

describe('what the request tells the model', () => {
  it('sends the developer note, capped, and omits it when there is none', async () => {
    const projectId = importProject(
      db,
      { family: 'theme', projectPath: 'wp-themes/demo', translateUrl: 't1' },
      catalogue([
        { msgid: 'Posted %s', extractedComments: 'translators: %s is a date' },
        { msgid: 'Plain' },
        { msgid: 'Long', extractedComments: 'x'.repeat(MAX_NOTE + 200) },
      ]),
    );
    const provider = stub();

    startTranslation(db, projectId, { provider, chunkSize: 10, lanes: 1 });
    await settled();

    const items = provider.calls[0]!.items;
    expect(items.find((item) => item.s === 'Posted %s')!.n).toBe('translators: %s is a date');
    expect('n' in items.find((item) => item.s === 'Plain')!).toBe(false);
    expect(items.find((item) => item.s === 'Long')!.n).toHaveLength(MAX_NOTE);
    // `u` and `x` were never populated and are gone.
    for (const item of items) {
      expect('u' in item).toBe(false);
      expect('x' in item).toBe(false);
    }
  });

  it('sends the project family', async () => {
    const projectId = importProject(
      db,
      { family: 'theme', projectPath: 'wp-themes/demo', translateUrl: 't2' },
      catalogue([{ msgid: 'Hello' }]),
    );
    const provider = stub();

    startTranslation(db, projectId, { provider, lanes: 1 });
    await settled();

    expect(provider.calls[0]!.context.project?.family).toBe('theme');
    expect(buildPrompt(provider.calls[0]!.context)).toContain('family: theme');
  });

  it('does not send whitespace-only sources; their translation is the source', async () => {
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'p', translateUrl: 't3' },
      catalogue([{ msgid: ' ' }, { msgid: 'Save' }, { msgid: '\n\n' }]),
    );
    const provider = stub();

    startTranslation(db, projectId, { provider, lanes: 1 });
    await settled();

    expect(provider.calls.flatMap((call) => call.items.map((item) => item.s))).toEqual(['Save']);
    const rows = db
      .prepare(`SELECT msgid, msgstr, state FROM translation_units ORDER BY ordinal`)
      .all() as { msgid: string; msgstr: string; state: string }[];
    expect(rows.map((row) => row.msgstr)).toEqual([' ', 'TR:Save', '\n\n']);
    expect(rows.every((row) => row.state === 'review')).toBe(true);
    expect(translateProgress().translated).toBe(3);
  });

  it('developerNote collapses whitespace and returns undefined when empty', () => {
    expect(developerNote('  a \n b ')).toBe('a b');
    expect(developerNote('   ')).toBeUndefined();
    expect(developerNote(null)).toBeUndefined();
  });
});

describe('the translate prompt', () => {
  const prompt = buildPrompt({ styleGuide: '', terms: [] });

  it('explains n as a note never to translate or echo, and no longer mentions u or x', () => {
    expect(prompt).toContain('"n" varsa geliştiricinin');
    expect(prompt).not.toContain('"u" varsa');
    expect(prompt).not.toContain('"x" varsa');
  });

  it('states the Turkish plural rule', () => {
    expect(prompt).toContain('nplurals=2; plural=(n>1)');
    expect(prompt).toContain('n=0 ve n=1');
    expect(prompt).toContain('"%d yorum" yazılır, "%d yorumlar" yazılmaz');
  });

  it('keeps NO_TOOLS and the JSON output contract', () => {
    expect(prompt).toContain('Hiçbir araç, komut ya da dosya okuma kullanma');
    expect(prompt).toContain('{"i": <aynı id>, "t": "<Türkçe çeviri>"}');
  });

  it('marks official terms and says they take precedence', () => {
    const withTerms = buildPrompt({
      styleGuide: '',
      terms: [
        {
          source: 'plugin',
          official: true,
          readings: [
            { translation: 'eklenti', pos: 'noun', official: true },
            { translation: 'tak', pos: 'verb' },
          ],
        },
      ],
    });
    expect(withTerms).toContain('- plugin = eklenti [resmî] (noun) | tak (verb)');
    expect(withTerms).toContain('önceliklidir');
  });

  it('exposes its static text without any project, term or style guide', () => {
    expect(PROMPT_TEMPLATE).toBe(prompt);
    expect(PROMPT_TEMPLATE).not.toContain('PROJE:');
  });
});

describe('the configured executable', () => {
  it('binaryFor returns the command the owner set, and nothing when it is empty', () => {
    expect(binaryFor(db, 'claude')).toBe('claude');
    updateAiAgent(db, 'claude', { command: '/opt/tools/claude' });
    expect(binaryFor(db, 'claude')).toBe('/opt/tools/claude');
    db.prepare(`UPDATE ai_agents SET command = '  ' WHERE id = 'claude'`).run();
    expect(binaryFor(db, 'claude')).toBeUndefined();
    expect(binaryFor(db, 'nonexistent')).toBeUndefined();
  });

  describe('a run spawns it', () => {
    let directory: string;
    let savedPath: string | undefined;

    beforeEach(() => {
      directory = mkdtempSync(join(tmpdir(), 'wp-translator-fake-'));
      savedPath = process.env.PATH;
    });
    afterEach(() => {
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      rmSync(directory, { recursive: true, force: true });
    });

    it('uses ai_agents.command instead of the default binary name', async () => {
      // A stand-in script, never an AI CLI; PATH is emptied so the default name
      // could not be found even if it existed.
      const script = join(directory, 'fake-claude');
      const seen = join(directory, 'argv.json');
      writeFileSync(
        script,
        `#!${process.execPath}
const fs = require('node:fs');
const prompt = process.argv[process.argv.length - 1];
fs.writeFileSync(${JSON.stringify(seen)}, JSON.stringify(process.argv.slice(2)));
const items = JSON.parse(prompt.slice(prompt.indexOf('JSON:\\n') + 6));
process.stdout.write(JSON.stringify(items.map((item) => ({ i: item.i, t: 'TR:' + item.s }))));
`,
      );
      chmodSync(script, 0o755);
      updateAiAgent(db, 'claude', { command: script });
      process.env.PATH = '';

      const projectId = importProject(
        db,
        { family: 'plugin', projectPath: 'p', translateUrl: 't4' },
        catalogue([{ msgid: 'Save' }]),
      );
      startTranslation(db, projectId, { engine: 'claude', lanes: 1 });
      await settled();

      expect(translateProgress()).toMatchObject({ translated: 1, errors: [] });
      expect(JSON.parse(readFileSync(seen, 'utf-8')) as string[]).toContain('-p');
    });
  });
});

describe('a child that ignores SIGTERM', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'wp-translator-stubborn-'));
  });
  afterEach(() => {
    delete process.env.WPT_PID_FILE;
    rmSync(directory, { recursive: true, force: true });
  });

  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const until = async (check: () => boolean, ms: number): Promise<boolean> => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (check()) return true;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return check();
  };

  for (const [name, invoke] of [
    ['claude', invokeClaude],
    ['codex', invokeCodex],
  ] as const) {
    it(`is killed after the grace period (${name})`, async () => {
      const script = join(directory, `stubborn-${name}`);
      const pidFile = join(directory, `${name}.pid`);
      writeFileSync(
        script,
        `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
      );
      chmodSync(script, 0o755);

      await expect(
        // Long enough for the child to start and install its handler on a busy
        // machine; a timeout that fires first kills it before it wrote its pid.
        invoke({ binary: script, prompt: 'x', timeoutMs: 2_000, killGraceMs: 200 }),
      ).rejects.toThrow(/timed out/);

      const pid = Number(readFileSync(pidFile, 'utf-8'));
      expect(await until(() => !alive(pid), 3_000)).toBe(true);
    });
  }

  // A user Stop or an app quit goes through the AbortSignal; spawn({ signal })
  // alone would send SIGTERM and leave this child running.
  for (const [name, invoke] of [
    ['claude', invokeClaude],
    ['codex', invokeCodex],
    ['agy', invokeAgy],
    ['opencode', invokeOpencode],
  ] as const) {
    it(`is killed when the run is aborted (${name})`, async () => {
      const script = join(directory, `stubborn-abort-${name}`);
      const pidFile = join(directory, `${name}-abort.pid`);
      writeFileSync(
        script,
        `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`,
      );
      chmodSync(script, 0o755);

      const controller = new AbortController();
      const run = (invoke as (call: object) => Promise<string>)({
        binary: script,
        prompt: 'x',
        schemaPath: join(directory, 'schema.json'),
        timeoutMs: 60_000,
        killGraceMs: 200,
        signal: controller.signal,
      });
      const failure = run.then(
        () => undefined,
        (error: unknown) => error as Error,
      );
      // Its content, not its existence: the file is created empty first, and pid 0
      // would then read as a process that never dies.
      expect(await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf-8') !== '', 8_000)).toBe(true);
      const pid = Number(readFileSync(pidFile, 'utf-8'));
      controller.abort();

      expect((await failure)?.name).toBe('AbortError');
      expect(await until(() => !alive(pid), 3_000)).toBe(true);
    });
  }
});

describe('reconcile', () => {
  const request: TranslationRequest = {
    items: [
      { i: 0, s: 'Save' },
      { i: 1, s: 'Cancel' },
    ],
    context: { styleGuide: '', terms: [] },
  };

  it('fails a reply that answers one id twice, instead of letting the last win', () => {
    expect(() =>
      reconcile(request, [
        { i: 0, t: 'Kaydet' },
        { i: 0, t: 'Sakla' },
        { i: 1, t: 'İptal' },
      ]),
    ).toThrow(/id 0 more than once/);
  });

  it('still accepts one answer per id', () => {
    expect(reconcile(request, [{ i: 1, t: 'İptal' }, { i: 0, t: 'Kaydet' }]).map((a) => a.t)).toEqual([
      'Kaydet',
      'İptal',
    ]);
  });
});

vi.setConfig({ testTimeout: 15_000 });

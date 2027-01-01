import type { AddressInfo } from 'node:net';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { startServer } from '../src/server/http.ts';
import { invokeAgy } from '../src/translate/agy.ts';
import { invokeClaude } from '../src/translate/claude.ts';
import { invokeCodex } from '../src/translate/codex.ts';
import { invokeOpencode } from '../src/translate/opencode.ts';
import { sampleCommand } from '../src/translate/sample.ts';

let server: ReturnType<typeof startServer>;
let base: string;
let db: ReturnType<typeof openDb>;

const get = async (path: string) => (await (await fetch(`${base}${path}`)).json()) as any;
const post = async (path: string, body: unknown) =>
  (await (await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })).json()) as any;

beforeAll(async () => {
  db = openDb(':memory:');
  server = startServer({ db, port: 0 });
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
  db.close();
});

describe('brand names over HTTP', () => {
  it('lists the defaults, saves one list sorted and without repeats, and refuses bad input', async () => {
    const first = await get('/api/settings/brands');
    expect(first.names).toContain('Slack');
    expect(first.builtIn).toContain('WordPress');

    expect(await post('/api/settings/brands', { names: ['Slack', ' Acme ', 'Slack', '', 'WordPress'] })).toMatchObject({
      ok: true,
      names: ['Acme', 'Slack'],
    });
    for (const names of ['Acme', undefined, [1], ['Acme', 'ACME'], ['Wordpress'], ['123'], ['x'.repeat(81)]]) {
      expect((await post('/api/settings/brands', { names })).error).toBeTruthy();
    }
    expect((await get('/api/settings/brands')).names).toEqual(['Acme', 'Slack']);
  });
});

describe('AI settings over HTTP', () => {
  it('saves enabled, model and command, and lists the enabled tools with models', async () => {
    const saved = await post('/api/settings/ai', {
      agents: [
        { id: 'claude', enabled: true, model: 'sonnet' },
        { id: 'codex', enabled: false },
      ],
    });
    expect(saved.ok).toBe(true);
    const list = (await get('/api/settings/ai')).agents as any[];
    const enabled = list.filter((a) => a.enabled);
    expect(enabled.map((a) => a.id)).toContain('claude');
    expect(enabled.find((a) => a.id === 'claude').model).toBe('sonnet');
    expect(list.find((a) => a.id === 'codex').enabled).toBe(false);
  });

  it('returns the exact sample command per tool, from the saved command and model', async () => {
    await post('/api/settings/ai', { agents: [{ id: 'claude', model: 'opus-x', command: '/opt/claude' }] });
    const claude = (await get('/api/settings/ai')).agents.find((a: any) => a.id === 'claude');
    expect(claude.sample.binary).toBe('/opt/claude');
    expect(claude.sample.args).toEqual(['-p', '--tools', '', '--effort', 'low', '--model', 'opus-x', '<prompt>']);
    expect(claude.sample.line).toBe('/opt/claude -p --tools "" --effort low --model opus-x <prompt>');
  });

  it('falls back to the default model when none is saved', async () => {
    await post('/api/settings/ai', { agents: [{ id: 'agy', model: '' }] });
    const agy = (await get('/api/settings/ai')).agents.find((a: any) => a.id === 'agy');
    expect(agy.sample.args).toContain(agy.defaultModel);
  });
});

describe('lanes per tool over HTTP', () => {
  const lanes = async (id: string): Promise<number> =>
    (await get('/api/settings/ai')).agents.find((a: any) => a.id === id).lanes;

  it('starts at 3 for every tool and stores what is saved', async () => {
    expect((await get('/api/settings/ai')).agents.map((a: any) => a.lanes)).toEqual([3, 3, 3, 3]);

    const saved = await post('/api/settings/ai', { agents: [{ id: 'claude', lanes: 10 }] });

    expect(saved.ok).toBe(true);
    expect(await lanes('claude')).toBe(10);
    expect(await lanes('codex')).toBe(3);
  });

  it.each([0, 11, 2.5, '4', ''])('refuses %j with 400 and stores nothing', async (bad) => {
    const res = await fetch(`${base}/api/settings/ai`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agents: [{ id: 'codex', lanes: 7 }, { id: 'claude', lanes: bad }] }),
    });

    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('1 ile 10');
    expect(await lanes('codex')).toBe(3);
  });
});

describe('the lanes migration', () => {
  it('gives the rows of an existing database 3 lanes', () => {
    const folder = mkdtempSync(join(tmpdir(), 'wp-translator-mig27-'));
    try {
      const path = join(folder, 'db.sqlite');
      const first = openDb(path);
      first.exec('ALTER TABLE ai_agents DROP COLUMN lanes');
      // Later migrations are replayed too.
      first.exec('DROP TABLE pipeline_unknown; DROP TABLE pipeline_subprojects; DROP TABLE pipeline_projects; DROP TABLE pipeline_runs');
      first.pragma('user_version = 26');
      first.close();

      const upgraded = openDb(path);
      expect(upgraded.prepare('SELECT DISTINCT lanes FROM ai_agents').pluck().all()).toEqual([3]);
      upgraded.close();
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe('the sample is what the real spawn runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wp-translator-sample-'));
  const out = join(dir, 'argv.json');
  const stub = join(dir, 'stub.js');
  writeFileSync(stub, `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));\nprocess.stdout.write('{}');\n`);
  chmodSync(stub, 0o755);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const PROMPT = 'REAL PROMPT';
  // A flag is any argument starting with '-', cut at '=' (agy's `-p=<value>`); a
  // value that follows a flag is kept so `--model x` must agree on x as well.
  const flagsOf = (args: string[], placeholders: Record<string, string>): string[] =>
    args.map((arg) => {
      const bare = arg.startsWith('-p=') ? '-p=' : arg;
      return placeholders[bare] ?? bare;
    });

  const runs: Record<string, () => Promise<string>> = {
    agy: () => invokeAgy({ binary: stub, model: 'm-1', schemaPath: '/tmp/s.json', prompt: PROMPT }),
    codex: () => invokeCodex({ binary: stub, model: 'm-1', schemaPath: '/tmp/s.json', prompt: PROMPT }),
    claude: () => invokeClaude({ binary: stub, model: 'm-1', prompt: PROMPT }),
    opencode: () =>
      invokeOpencode({ binary: stub, model: 'm-1', agent: 'wp-translator', payloadPath: '/tmp/p.json', prompt: PROMPT }),
  };

  it.each(Object.keys(runs))('%s: sample flags equal the real spawn flags', async (engine) => {
    await runs[engine]!();
    const real = JSON.parse(readFileSync(out, 'utf-8')) as string[];
    const sample = sampleCommand(engine, undefined, 'm-1')!;
    const normalise = (args: string[], path: string, prompt: string) =>
      args.map((a) => (a === path ? '<file>' : a === prompt ? '<prompt>' : a.startsWith('-p=') ? '-p=<prompt>' : a));
    const realNorm = normalise(real, engine === 'opencode' ? '/tmp/p.json' : '/tmp/s.json', PROMPT);
    const sampleNorm = normalise(sample.args, engine === 'opencode' ? '<payload.json>' : '<schema.json>', '<prompt>');
    expect(sampleNorm).toEqual(realNorm);
    expect(flagsOf(sample.args, {}).filter((a) => a.startsWith('-'))).toEqual(
      flagsOf(real, {}).filter((a) => a.startsWith('-')).map((a) => (a.startsWith('-p=') ? '-p=' : a)),
    );
  });

  it('an unknown engine has no sample', () => {
    expect(sampleCommand('nope', undefined, undefined)).toBeNull();
  });
});

describe('Settings screen shape', async () => {
  const src = readFileSync(new URL('../panel/src/Settings.vue', import.meta.url), 'utf-8');
  it('has a lanes number field bound to the saved value', () => {
    expect(src).toContain('Eşzamanlı worker');
    expect(src).toMatch(/v-model\.number="agent\.lanes"[\s\S]*?type="number"[\s\S]*?max="10"/);
  });

  it('renders the server sample, not a hand-written string', () => {
    expect(src).toMatch(/agent\.sample\?\.line/);
    expect(src).not.toMatch(/computeBashSample/);
  });
});

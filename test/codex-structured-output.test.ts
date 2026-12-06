import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { askPartsOfSpeech } from '../src/glossary/aiPos.ts';
import { askModel } from '../src/judge/ask.ts';
import { agyArgs } from '../src/translate/agy.ts';
import { claudeArgs } from '../src/translate/claude.ts';
import { CodexProvider, codexArgs } from '../src/translate/codex.ts';
import { opencodeArgs } from '../src/translate/opencode.ts';

interface CapturedCall {
  args: string[];
  schema: {
    type: string;
    additionalProperties: boolean;
    required: string[];
    properties: {
      items: {
        items: {
          type: string;
          additionalProperties: boolean;
          properties: Record<string, { type: string | string[] }>;
          required: string[];
        };
      };
    };
  };
}

let directory: string;
let binary: string;
let capturePath: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'wpt-codex-test-'));
  binary = join(directory, 'fake-codex.cjs');
  capturePath = join(directory, 'capture.json');
  const script = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const schema = JSON.parse(fs.readFileSync(args[args.indexOf('--output-schema') + 1], 'utf8'));
fs.writeFileSync(${JSON.stringify(capturePath)}, JSON.stringify({ args, schema }));
const prompt = args[args.length - 1];
if (args.includes('fail-model')) {
  fs.writeSync(2, 'Codex startup\\n--------\\nuser\\n' + prompt + '\\nERROR: ' + JSON.stringify({ error: { message: 'invalid schema' } }) + '\\n');
  process.exit(1);
}
const inputs = JSON.parse(prompt.slice(prompt.lastIndexOf('JSON:\\n') + 6));
const fields = schema.properties.items.items.properties;
const items = inputs.map(item => fields.ok
  ? { i: item.i, k: item.k, ok: true, why: '', mine: '' }
  : fields.pos ? { i: item.i, pos: 'verb' } : { i: item.i, t: 'Kaydet', tp: null });
fs.writeSync(1, JSON.stringify({ items }));
`;
  await writeFile(binary, script, { mode: 0o755 });
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function capture(): Promise<CapturedCall> {
  return JSON.parse(await readFile(capturePath, 'utf8')) as CapturedCall;
}

function expectStrictSchema(call: CapturedCall, fields: string[]): void {
  expect(call.schema).toMatchObject({ type: 'object', additionalProperties: false, required: ['items'] });
  const item = call.schema.properties.items.items;
  expect(item.type).toBe('object');
  expect(item.additionalProperties).toBe(false);
  expect(Object.keys(item.properties).sort()).toEqual([...fields].sort());
  expect([...item.required].sort()).toEqual([...fields].sort());
  expect(call.args).toContain('model_reasoning_effort="low"');
  expect(call.args).toContain('--output-schema');
}

describe('Codex structured output through a CLI process', () => {
  it('translates a singular with strict schema and a null plural', async () => {
    const provider = new CodexProvider({ binary, model: 'test-model' });
    const result = await provider.translate({
      items: [{ i: 8, s: 'Save' }], context: { styleGuide: '', terms: [] },
    });
    expect(result).toEqual([{ i: 8, t: 'Kaydet' }]);
    const call = await capture();
    expectStrictSchema(call, ['i', 't', 'tp']);
    expect(call.schema.properties.items.items.properties.tp?.type).toEqual(['string', 'null']);
    expect(call.args).toContain('test-model');
  });

  it('judges using the echoed token and strict schema', async () => {
    const db = openDb(':memory:');
    try {
      const result = await askModel(db, [{ id: 91, source: 'Save', translation: 'Kaydet' }],
        { styleGuide: '', terms: [] }, { engine: 'codex', binary, model: 'test-model' });
      expect(result.asked).toBe(1);
      expect(result.judgements).toEqual([expect.objectContaining({ id: 91, verdict: 'agreed', basis: 'model' })]);
      expectStrictSchema(await capture(), ['i', 'k', 'ok', 'why', 'mine']);
    } finally {
      db.close();
    }
  });

  it('classifies glossary entries with strict schema', async () => {
    const db = openDb(':memory:');
    try {
      const result = await askPartsOfSpeech(db, [{ source: 'Save', translation: 'Kaydet' }],
        { engine: 'codex', binary, model: 'test-model' });
      expect(result).toEqual(['verb']);
      expectStrictSchema(await capture(), ['i', 'pos']);
    } finally {
      db.close();
    }
  });

  it('reports the CLI error without including its echoed prompt', async () => {
    const db = openDb(':memory:');
    try {
      const result = await askModel(db, [{ id: 91, source: 'SECRET SOURCE STRING', translation: 'Gizli' }],
        { styleGuide: '', terms: [] }, { engine: 'codex', binary, model: 'fail-model' });
      expect(result.unreachable).toContain('invalid schema');
      expect(result.unreachable).not.toContain('SECRET SOURCE STRING');
      expect(result.judgements[0]).toMatchObject({ verdict: 'unknown' });
      expect(result.judgements[0]!.reason).not.toContain('SECRET SOURCE STRING');
    } finally {
      db.close();
    }
  });
});

describe('AI CLI default reasoning arguments', () => {
  it('requests low effort for codex, claude, and agy with or without a model', () => {
    expect(codexArgs({ prompt: 'p' })).toContain('model_reasoning_effort="low"');
    expect(codexArgs({ prompt: 'p', model: 'model' })).toContain('model_reasoning_effort="low"');
    expect(claudeArgs({ prompt: 'p' })).toEqual(expect.arrayContaining(['--effort', 'low']));
    expect(claudeArgs({ prompt: 'p', model: 'model' })).toEqual(expect.arrayContaining(['--effort', 'low']));
    expect(agyArgs({ prompt: 'p', schemaPath: 'schema' })).toEqual(expect.arrayContaining(['--effort', 'low']));
    expect(agyArgs({ prompt: 'p', schemaPath: 'schema', model: 'model' })).toEqual(expect.arrayContaining(['--effort', 'low']));
  });

  it('preserves agy fixed-effort model IDs', () => {
    const args = agyArgs({ prompt: 'p', schemaPath: 'schema', model: 'model-high' });
    expect(args).toContain('model-high');
    expect(args).not.toContain('--effort');
  });

  it('sets the opencode model variant to low and preserves an explicit variant', () => {
    expect(opencodeArgs({ prompt: 'p', model: 'provider/model' })).toContain('provider/model#low');
    expect(opencodeArgs({ prompt: 'p', model: 'provider/model#high' })).toContain('provider/model#high');
    expect(opencodeArgs({ prompt: 'p' })).not.toContain('--model');
  });
});

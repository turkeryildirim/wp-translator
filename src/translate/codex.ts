import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortError, terminate, terminateOnAbort } from './kill.ts';
import { buildPrompt } from './prompt.ts';
import { parseResponse, reconcile } from './opencode.ts';
import type { ResponseItem, TranslationProvider, TranslationRequest } from './types.ts';

export interface CodexOptions {
  model?: string;
  binary?: string;
  timeoutMs?: number;
  /** Grace between SIGTERM and SIGKILL on a timeout. */
  killGraceMs?: number;
  onLine?: (line: string) => void;
}

export const DEFAULT_TIMEOUT_MS = 240_000;

/** Codex applies strict Structured Outputs to the root and every item. */
export function codexItemsSchema(properties: Record<string, { type: string | string[]; enum?: string[] }>) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          properties,
          required: Object.keys(properties),
        },
      },
    },
    required: ['items'],
  };
}

const SCHEMA = codexItemsSchema({
  i: { type: 'integer' },
  t: { type: 'string' },
  tp: { type: ['string', 'null'] },
});

export const CODEX_ITEMS_FORMAT = 'Wrap the answer array in an object with a single "items" key.';

export class CodexProvider implements TranslationProvider {
  readonly name = 'codex';
  private readonly options: CodexOptions;

  constructor(options: CodexOptions = {}) {
    this.options = options;
  }

  async translate(request: TranslationRequest, signal?: AbortSignal): Promise<ResponseItem[]> {
    const directory = await mkdtemp(join(tmpdir(), 'wp-translator-codex-'));
    const schemaPath = join(directory, 'schema.json');

    try {
      await writeFile(schemaPath, JSON.stringify(SCHEMA), 'utf-8');
      const prompt = `${buildPrompt(request.context)}\n${CODEX_ITEMS_FORMAT} Use null for "tp" if there is no plural.\n\nJSON:\n${JSON.stringify(request.items)}`;
      const stdout = await invokeCodex({ ...this.options, schemaPath, prompt, signal });
      return reconcile(request, parseCodexResponse(stdout));
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}

export interface CodexCall extends CodexOptions {
  schemaPath?: string;
  prompt: string;
  signal?: AbortSignal | undefined;
}

/** The arguments of one codex run. The real spawn and the Settings sample both use this. */
export function codexArgs(call: Pick<CodexCall, 'prompt' | 'model' | 'schemaPath'>): string[] {
  const args = ['exec', '--sandbox', 'read-only', '-c', 'model_reasoning_effort="low"'];
  if (call.model) args.push('-m', call.model);
  if (call.schemaPath) args.push('--output-schema', call.schemaPath);
  args.push(call.prompt);
  return args;
}

/** Run codex once and return raw stdout. */
export function invokeCodex(call: CodexCall): Promise<string> {
  const args = codexArgs(call);

  const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (call.signal?.aborted) return Promise.reject(abortError());

  return new Promise<string>((resolve, reject) => {
    const child = spawn(call.binary ?? 'codex', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      terminate(child, call.killGraceMs);
      reject(new Error(`codex timed out after ${(timeoutMs / 1000).toFixed(0)}s`));
    }, timeoutMs);

    terminateOnAbort(child, call.signal, call.killGraceMs, (error) => {
      killed = true;
      clearTimeout(timer);
      reject(error);
    });

    child.stdout.on('data', (chunk: Buffer) => {
      out.push(chunk);
      if (call.onLine) {
        for (const line of chunk.toString('utf-8').split('\n')) {
          if (line.trim()) call.onLine(line);
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));

    child.on('error', (problem) => {
      clearTimeout(timer);
      reject(problem);
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      if (killed) return;
      if (code !== 0) {
        const errorText = codexError(Buffer.concat(err).toString('utf-8'), call.prompt);
        reject(new Error(`codex exited ${code}: ${errorText}`));
        return;
      }
      resolve(Buffer.concat(out).toString('utf-8'));
    });
  });
}

function codexError(stderr: string, prompt: string): string {
  // Codex echoes the user turn before its diagnostics. Report the errors only.
  const promptLines = new Set(prompt.split(/\r?\n/).map((line) => line.trim()));
  const diagnostics = stderr.split(/\r?\n/).map((line) => line.trim()).filter((line) =>
    /^(?:error:|fatal:|not inside)/i.test(line) && !promptLines.has(line),
  );
  for (const line of diagnostics.toReversed()) {
    const json = /^ERROR:\s*(\{.*\})$/i.exec(line)?.[1];
    if (!json) continue;
    try {
      const event = JSON.parse(json) as { error?: { message?: unknown }; message?: unknown };
      const message = event.error?.message ?? event.message;
      if (typeof message === 'string' && message.trim()) return message;
    } catch {
      // A plain CLI diagnostic may contain braces without being JSON.
    }
  }
  return diagnostics.at(-1) || 'unknown error';
}

export function codexItems(text: string): unknown[] {
  try {
    const parsed = JSON.parse(text.trim()) as { items?: unknown };
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
      return parsed.items;
    }
  } catch {}
  return parseResponse(text);
}

export function parseCodexResponse(text: string): ResponseItem[] {
  const items = codexItems(text) as Array<(Omit<ResponseItem, 'tp'> & { tp?: string | null }) | null>;
  return items.map((item) => {
    if (item?.tp !== null) return item as ResponseItem;
    const { tp, ...singular } = item;
    return singular;
  });
}

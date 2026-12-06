import { spawn } from 'node:child_process';
import { abortError, terminate, terminateOnAbort } from './kill.ts';
import { buildPrompt } from './prompt.ts';
import { jsonArray, reconcile } from './opencode.ts';
import type { ResponseItem, TranslationProvider, TranslationRequest } from './types.ts';

export interface ClaudeOptions {
  model?: string;
  binary?: string;
  timeoutMs?: number;
  /** Grace between SIGTERM and SIGKILL on a timeout. */
  killGraceMs?: number;
  onLine?: (line: string) => void;
}

export const DEFAULT_TIMEOUT_MS = 240_000;

export class ClaudeProvider implements TranslationProvider {
  readonly name = 'claude';
  private readonly options: ClaudeOptions;

  constructor(options: ClaudeOptions = {}) {
    this.options = options;
  }

  async translate(request: TranslationRequest, signal?: AbortSignal): Promise<ResponseItem[]> {
    const prompt = `${buildPrompt(request.context)}\n\nJSON:\n${JSON.stringify(request.items)}`;
    const stdout = await invokeClaude({ ...this.options, prompt, signal });
    return reconcile(request, parseClaudeResponse(stdout));
  }
}

export interface ClaudeCall extends ClaudeOptions {
  prompt: string;
  signal?: AbortSignal | undefined;
}

/** The arguments of one claude run. The real spawn and the Settings sample both use this. */
export function claudeArgs(call: Pick<ClaudeCall, 'prompt' | 'model'>): string[] {
  const args = ['-p', '--tools', '', '--effort', 'low'];
  if (call.model) args.push('--model', call.model);
  args.push(call.prompt);
  return args;
}

/** Run claude once and return raw stdout. */
export function invokeClaude(call: ClaudeCall): Promise<string> {
  const args = claudeArgs(call);

  const timeoutMs = call.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (call.signal?.aborted) return Promise.reject(abortError());

  return new Promise<string>((resolve, reject) => {
    const child = spawn(call.binary ?? 'claude', args, {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: process.platform === 'win32',
    });

    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let killed = false;

    const timer = setTimeout(() => {
      killed = true;
      terminate(child, call.killGraceMs);
      reject(new Error(`claude timed out after ${(timeoutMs / 1000).toFixed(0)}s`));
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
        const errorText = Buffer.concat(err).toString('utf-8').trim();
        reject(new Error(`claude exited ${code}: ${errorText || 'unknown error'}`));
        return;
      }
      resolve(Buffer.concat(out).toString('utf-8'));
    });
  });
}

export function parseClaudeResponse(text: string): ResponseItem[] {
  try {
    const parsed = JSON.parse(text.trim()) as { items?: unknown };
    if (parsed && typeof parsed === 'object' && Array.isArray(parsed.items)) {
      return parsed.items as ResponseItem[];
    }
  } catch {}
  return jsonArray(text) as ResponseItem[];
}

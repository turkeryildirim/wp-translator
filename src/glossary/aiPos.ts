import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '../db/open.ts';
import { binaryFor, listAiAgents } from '../db/aiSettings.ts';
import { logMessage } from '../db/logs.ts';
import { agyItems, invokeAgy } from '../translate/agy.ts';
import { invokeClaude } from '../translate/claude.ts';
import { CODEX_ITEMS_FORMAT, codexItems, codexItemsSchema, invokeCodex } from '../translate/codex.ts';
import { collectText, invokeOpencode, jsonArray, providerError } from '../translate/opencode.ts';
import { NO_TOOLS } from '../translate/prompt.ts';
import { badRequest, markLogged } from '../server/errors.ts';
import { styleGuideFor } from '../server/tags.ts';

/**
 * The parts of speech a glossary row may carry. `panel/src/pos.ts` holds the same
 * list for the dropdowns; `test/spec-sozluk.test.ts` pins that they agree.
 */
export const POS_VALUES: readonly string[] = [
  'noun',
  'verb',
  'adjective',
  'adverb',
  'pronoun',
  'preposition',
  'expression',
  'abbreviation',
];

export const isKnownPos = (value: unknown): value is string =>
  typeof value === 'string' && POS_VALUES.includes(value);

export type PosEngine = 'opencode' | 'agy' | 'claude' | 'codex';
const ENGINES: readonly string[] = ['opencode', 'agy', 'claude', 'codex'];

/** One {source, translation} pair the model is asked to classify. */
export interface PosQuestion {
  source: string;
  sourcePlural?: string | null;
  translation: string;
  translationPlural?: string | null;
}

export interface PosAskOptions {
  engine?: string | undefined;
  model?: string | undefined;
  agent?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** Executable override; defaults to the command configured in Settings. */
  binary?: string | undefined;
}

/** Rows per request. A bigger selection goes out as several requests, all before anything is written. */
export const POS_CHUNK = 100;
/** More than this in one action is refused: it would be dozens of paid requests. */
export const POS_MAX_ROWS = 1000;

const POS_FIELDS = { i: { type: 'integer' }, pos: { type: 'string', enum: [...POS_VALUES] } };

const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: POS_FIELDS,
        required: ['i', 'pos'],
      },
    },
  },
  required: ['items'],
};

/** The instruction that precedes the JSON payload. Exported for the prompt-shape test. */
export function buildPosPrompt(styleGuide: string): string {
  return [
    NO_TOOLS,
    '',
    'You are classifying entries of an English to Turkish WordPress glossary by part of speech.',
    'The JSON below is a list of {"i", "s", "t"} objects: "s" is the English source, "t" its Turkish translation',
    '("sp" and "tp" are the plural forms when present). Decide the part of speech the English source has',
    'in this pair, using the Turkish translation to resolve ambiguity (for example "Archive" translated "Arşivle" is a verb).',
    '',
    `Allowed values for "pos", exactly as written: ${POS_VALUES.join(', ')}.`,
    '',
    'OUTPUT FORMAT, follow it literally: a single JSON array, one object per input item, nothing else.',
    'Each object is {"i": <the same i>, "pos": "<one allowed value>"}. Answer every item, do not add items,',
    'no prose, no markdown fence.',
    ...(styleGuide.trim()
      ? ['', "The owner's style guide (global rules, apply them where they concern the words):", styleGuide.trim()]
      : []),
  ].join('\n');
}

/** Resolve which tool to ask, or fail in Turkish. Never picks a different tool than the one named. */
function resolveEngine(db: Db, options: PosAskOptions): { engine: PosEngine; model: string | undefined } {
  const agents = listAiAgents(db);
  let engine = options.engine?.trim();
  if (!engine) {
    const enabled = agents.filter((agent) => agent.enabled);
    if (enabled.length !== 1) {
      throw badRequest(
        enabled.length === 0
          ? 'Etkin bir yapay zekâ aracı yok. Genel Ayarlar’dan bir araç etkinleştirin.'
          : 'Birden fazla yapay zekâ aracı etkin; hangisinin kullanılacağını seçin.',
      );
    }
    engine = enabled[0]!.id;
  }
  if (!ENGINES.includes(engine)) throw badRequest(`Bilinmeyen yapay zekâ aracı: ${engine}`);
  const record = agents.find((agent) => agent.id === engine);
  const model = options.model?.trim() || record?.model.trim() || record?.defaultModel.trim() || undefined;
  return { engine: engine as PosEngine, model };
}

async function invoke(
  engine: PosEngine,
  prompt: string,
  schemaPath: string,
  options: PosAskOptions,
  model: string | undefined,
  binary: string | undefined,
): Promise<unknown[]> {
  const common = {
    ...(binary ? { binary } : {}),
    ...(model ? { model } : {}),
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    prompt,
  };
  if (engine === 'claude') return jsonArray(await invokeClaude(common));
  if (engine === 'codex') return codexItems(await invokeCodex({ ...common, schemaPath }));
  if (engine === 'opencode') {
    const stdout = await invokeOpencode({ ...common, ...(options.agent ? { agent: options.agent } : {}) });
    const text = collectText(stdout);
    if (!text.trim()) {
      const reported = providerError(stdout);
      throw new Error(reported ? `opencode: ${reported}` : 'opencode boş yanıt verdi.');
    }
    return jsonArray(text);
  }
  return agyItems(await invokeAgy({ ...common, schemaPath }));
}

/**
 * Validate a reply strictly against what was asked: every `i` an integer in range
 * exactly once, every `pos` one of the allowed values. Anything else fails the
 * whole request; there is no guessing and no fallback to the rule-based heuristic.
 */
export function readPartsOfSpeech(count: number, items: readonly unknown[]): string[] {
  const out: (string | undefined)[] = new Array<string | undefined>(count).fill(undefined);
  for (const item of items) {
    const entry = item as { i?: unknown; pos?: unknown } | null;
    const at = entry?.i;
    if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at >= count) {
      throw new Error('modelin yanıtındaki numaralandırma gönderilenle eşleşmedi');
    }
    if (out[at] !== undefined) throw new Error('modelin yanıtında aynı numara birden fazla kez geçiyor');
    if (!isKnownPos(entry?.pos)) {
      throw new Error(`model geçersiz bir kelime türü verdi: ${JSON.stringify(entry?.pos ?? null)}`);
    }
    out[at] = entry.pos;
  }
  const missing = out.findIndex((value) => value === undefined);
  if (missing >= 0) throw new Error(`model ${missing + 1}. girdi için yanıt vermedi`);
  return out as string[];
}

/**
 * Ask the chosen AI tool for the part of speech of each pair, in batched requests.
 * On any failure a Turkish error is thrown (already written to `system_logs`,
 * category `glossary`) and the caller must write nothing.
 */
export async function askPartsOfSpeech(
  db: Db,
  pairs: readonly PosQuestion[],
  options: PosAskOptions = {},
): Promise<string[]> {
  if (pairs.length === 0) return [];
  if (pairs.length > POS_MAX_ROWS) {
    throw badRequest(
      `Yapay zekâ ile en fazla ${POS_MAX_ROWS} girdi için kelime türü belirlenebilir; seçimi daraltın.`,
    );
  }
  const { engine, model } = resolveEngine(db, options);
  const binary = options.binary ?? binaryFor(db, engine);
  // The owner's global prompt goes into every AI request: project 0 has no tags, so only the global rules.
  const outputFormat = engine === 'codex' ? `\n${CODEX_ITEMS_FORMAT}` : '';
  const prompt = `${buildPosPrompt(styleGuideFor(db, 0))}${outputFormat}`;

  const directory = await mkdtemp(join(tmpdir(), 'wp-translator-pos-'));
  try {
    const schemaPath = join(directory, 'schema.json');
    const schema = engine === 'codex' ? codexItemsSchema(POS_FIELDS) : SCHEMA;
    await writeFile(schemaPath, JSON.stringify(schema), 'utf-8');

    const answers: string[] = [];
    for (let from = 0; from < pairs.length; from += POS_CHUNK) {
      const slice = pairs.slice(from, from + POS_CHUNK);
      const payload = slice.map((pair, i) => ({
        i,
        s: pair.source,
        ...(pair.sourcePlural ? { sp: pair.sourcePlural } : {}),
        t: pair.translation,
        ...(pair.translationPlural ? { tp: pair.translationPlural } : {}),
      }));
      const items = await invoke(
        engine,
        `${prompt}\n\nJSON:\n${JSON.stringify(payload)}`,
        schemaPath,
        options,
        model,
        binary,
      );
      answers.push(...readPartsOfSpeech(slice.length, items));
    }
    return answers;
  } catch (problem) {
    if (options.signal?.aborted) throw problem;
    if (problem instanceof Error && problem.name === 'HttpError') throw problem;
    const reason = problem instanceof Error ? problem.message : String(problem);
    logMessage(db, {
      level: 'error',
      category: 'glossary',
      message: `Kelime türü yapay zekâ ile belirlenemedi (${engine}/${model ?? 'varsayılan model'}): ${reason}`,
      details: { engine, model, rows: pairs.length, error: reason },
    });
    throw markLogged(
      badRequest(`Kelime türü yapay zekâ ile belirlenemedi (${engine}): ${reason}. Hiçbir girdi eklenmedi.`),
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

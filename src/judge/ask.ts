import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Db } from '../db/open.ts';
import { markUsed, recall, recallAnyRules, remember, rulesKey } from '../ai/memory.ts';
import { agyItems, invokeAgy } from '../translate/agy.ts';
import { invokeClaude } from '../translate/claude.ts';
import { CODEX_ITEMS_FORMAT, codexItems, codexItemsSchema, invokeCodex } from '../translate/codex.ts';
import { collectText, invokeOpencode, jsonArray, providerError } from '../translate/opencode.ts';
import { unescapeEchoedQuotes } from '../text/escapes.ts';
import type { Engine } from '../server/translate.ts';
import { createHash } from 'node:crypto';
import { binaryFor } from '../db/aiSettings.ts';
import {
  buildJudgePrompt,
  echoToken,
  JUDGE_PROMPT_TEMPLATE,
  toJudgeItems,
  type JudgeContext,
} from './prompt.ts';
import { judgeKey, proposalFor, type Judgement, type OpenSubmission } from './verdict.ts';

type Submission = OpenSubmission;

/** One verdict as the model returns it. */
export interface Opinion {
  i: number;
  k: string;
  ok: boolean;
  why?: string;
  mine?: string;
}

const OPINION_FIELDS = {
  i: { type: 'integer' },
  k: { type: 'string' },
  ok: { type: 'boolean' },
  why: { type: 'string' },
  mine: { type: 'string' },
};

const SCHEMA = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: OPINION_FIELDS,
        required: ['i', 'k', 'ok'],
      },
    },
  },
  required: ['items'],
};

export { judgeKey };

/** Identifies the judge prompt's static text; part of every verdict's rules key. */
const TEMPLATE_DIGEST = createHash('sha256').update(JUDGE_PROMPT_TEMPLATE).digest('hex');

/**
 * The rules one answer was given under, as the memory key's second half.
 *
 * A verdict is only as good as who gave it and what they were shown, so the key
 * covers the style guide, the engine and the model that actually answered
 * (`default` when none was named), this item's own evidence, and a digest of the
 * glossary terms that apply to this item's source. An answer from an older model
 * or an older glossary therefore stops matching instead of being served forever.
 * Only terms occurring in the item's own source count, so that an unrelated term
 * elsewhere in the batch does not retire this item's answers.
 */
export function judgeRulesKey(
  context: JudgeContext,
  options: Pick<AskOptions, 'engine' | 'model'>,
  submission: Submission,
): string {
  const source = submission.source.toLowerCase();
  const terms = context.terms
    .filter((term) => source.includes(term.source.toLowerCase()))
    .map((term) => [term.source, term.readings.map((r) => [r.translation, r.pos ?? '', r.note ?? ''])]);
  const termsDigest = createHash('sha256').update(JSON.stringify(terms)).digest('hex');
  return rulesKey(
    JSON.stringify([
      context.styleGuide,
      options.engine ?? 'agy',
      options.model?.trim() || 'default',
      submission.evidence ?? [],
      termsDigest,
      TEMPLATE_DIGEST,
    ]),
  );
}

export interface AskResult {
  judgements: Judgement[];
  /** How many reached the model, rather than its memory. */
  asked: number;
  /**
   * Why the provider could not be asked at all, where that is what happened.
   *
   * An `unknown` verdict says nothing about which of two things went wrong: the
   * model answered the batch and skipped this one id, or there was no answer
   * because the CLI is out of quota and hanging. A caller walking thousands of
   * rows has to tell them apart — the first is one row to leave alone, the second
   * is a reason to stop — and it cannot do that from a sentence, nor from "every
   * verdict is unknown", because the glossary settles rows in the same batch.
   */
  unreachable?: string;
}

export interface AskOptions {
  /** Which CLI to ask. agy/codex enforces the answer's shape; opencode/claude is parsed. */
  engine?: Engine | undefined;
  model?: string | undefined;
  /** opencode only: the tool-free agent. */
  agent?: string | undefined;
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
  /** The executable to spawn; defaults to the command set for the engine in Settings. */
  binary?: string | undefined;
}

/**
 * Ask the model to judge a batch, and turn its answer into judgements.
 *
 * Anything already answered under the same rules is served from memory and never
 * asked again — the same string turns up across project after project. Either CLI
 * can be asked: agy is given a schema and hands back the items parsed, opencode
 * cannot be told a shape so its text is scraped for the array.
 */
export async function askModel(
  db: Db,
  submissions: readonly Submission[],
  context: JudgeContext,
  options: AskOptions = {},
): Promise<AskResult> {
  if (submissions.length === 0) return { judgements: [], asked: 0 };

  const answers = new Map<number, Judgement>();
  const toAsk: Submission[] = [];

  for (const submission of submissions) {
    const known = recall<Judgement>(
      db,
      'judgement',
      judgeKey(submission),
      judgeRulesKey(context, options, submission),
    );
    if (known) {
      answers.set(submission.id, settle(submission, known.answer));
      continue;
    }
    // Same entry judged earlier under other rules (another style guide, engine,
    // model or project): reused as is when every stored answer agrees.
    const earlier = agreedJudgement(db, submission);
    if (earlier) {
      answers.set(submission.id, settle(submission, earlier.answer));
      markUsed(db, earlier.id);
    } else toAsk.push(submission);
  }

  let silence = 'Model bu dizge için yanıt vermedi.';
  let unreachable: string | undefined;

  if (toAsk.length > 0) {
    const directory = await mkdtemp(join(tmpdir(), 'wp-translator-judge-'));
    const schemaPath = join(directory, 'schema.json');
    let opinions: unknown[] | undefined;

    try {
      const usesCodex = options.engine === 'codex';
      const schema = usesCodex ? codexItemsSchema(OPINION_FIELDS) : SCHEMA;
      await writeFile(schemaPath, JSON.stringify(schema), 'utf-8');
      const outputFormat = usesCodex ? `\n${CODEX_ITEMS_FORMAT} Use empty strings for "why" and "mine" when appropriate.` : '';
      const prompt = `${buildJudgePrompt(context)}${outputFormat}\n\nJSON:\n${JSON.stringify(toJudgeItems(toAsk))}`;
      // The executable the owner configured, exactly as a translate run uses it.
      const binary = options.binary ?? binaryFor(db, options.engine ?? 'agy');
      opinions = await opinionsFrom(prompt, schemaPath, options, binary);
    } catch (problem) {
      // A model that cannot be reached or cannot be read leaves these rows
      // undecided instead of failing the batch: the verdicts the checks and the
      // glossary already settled are worth keeping, and nothing is ever approved
      // on an `unknown`. The reason carries the error so it reaches the row.
      if (options.signal?.aborted) throw problem;
      unreachable = problem instanceof Error ? problem.message : String(problem);
      silence = `Model yanıt vermedi: ${unreachable}`;
    } finally {
      await rm(directory, { recursive: true, force: true });
    }

    for (const judgement of opinions ? readOpinions(toAsk, opinions) : []) {
      answers.set(judgement.id, judgement);
      const submission = toAsk.find((candidate) => candidate.id === judgement.id);
      // An unknown is not an answer; keeping it would cache a silence.
      if (submission && judgement.verdict !== 'unknown') {
        remember(db, {
          kind: 'judgement',
          keyHash: judgeKey(submission),
          rulesHash: judgeRulesKey(context, options, submission),
          sourceText: submission.source,
          question: {
            source: submission.source,
            ...(submission.context ? { context: submission.context } : {}),
            translation: submission.translation,
          },
          answer: forget(judgement),
          model: options.model ?? null,
          engine: options.engine ?? 'agy',
        });
      }
    }
  }

  return {
    judgements: submissions.map(
      (submission) =>
        answers.get(submission.id) ?? {
          id: submission.id,
          verdict: 'unknown',
          basis: 'model',
          reason: silence,
        },
    ),
    asked: toAsk.length,
    ...(unreachable ? { unreachable } : {}),
  };
}

/**
 * The lowest-id stored judgement of this question under any rules, when there is
 * one and every stored judgement carries the same `agreed` or `flagged` verdict;
 * otherwise null (the model is asked).
 */
function agreedJudgement(db: Db, submission: Submission): { id: number; answer: Judgement } | null {
  const rows = recallAnyRules<Judgement>(db, 'judgement', judgeKey(submission));
  if (rows.length === 0) return null;
  const verdict = rows[0]!.answer.verdict;
  if (verdict !== 'agreed' && verdict !== 'flagged') return null;
  if (rows.some((row) => row.answer.verdict !== verdict)) return null;
  const first = rows.reduce((low, row) => (row.id < low.id ? row : low));
  return { id: first.id, answer: first.answer };
}

/**
 * A judgement with its proposal worked out for this submission.
 *
 * `proposal` is `expected` gated by the quality checks, so it is derived and
 * never taken from what was stored: a remembered opinion has to be re-gated
 * against today's checks, and one remembered before proposals existed carries
 * none at all.
 */
function settle(submission: Submission, answer: Judgement): Judgement {
  const { proposal: _derived, expected: _asStored, ...rest } = answer;
  const expected = answer.expected
    ? unescapeEchoedQuotes(submission.source, answer.expected)
    : fallbackWording(submission, answer.verdict === 'flagged');
  const proposal = expected
    ? proposalFor(submission, expected, wordingPluralFor(submission, expected))
    : undefined;
  return {
    ...rest,
    id: submission.id,
    basis: 'memory',
    ...(expected ? { expected } : {}),
    ...(proposal ? { proposal } : {}),
  };
}

/**
 * Put the question to whichever CLI was asked for.
 *
 * agy is given the schema and answers in it. opencode has no such flag, so the
 * prompt's own output rules are all there is and the array is cut out of the text —
 * the same scraping its translations go through.
 */
async function opinionsFrom(
  prompt: string,
  schemaPath: string,
  options: AskOptions,
  binary: string | undefined,
): Promise<unknown[]> {
  const exe = binary ? { binary } : {};
  if (options.engine === 'claude') {
    const stdout = await invokeClaude({
      ...exe,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      prompt,
    });
    return jsonArray(stdout);
  }

  if (options.engine === 'codex') {
    const stdout = await invokeCodex({
      ...exe,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      schemaPath,
      prompt,
    });
    return codexItems(stdout);
  }

  if (options.engine === 'opencode') {
    const stdout = await invokeOpencode({
      ...exe,
      ...(options.model ? { model: options.model } : {}),
      ...(options.agent ? { agent: options.agent } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      prompt,
    });

    const text = collectText(stdout);
    if (!text.trim()) {
      const reported = providerError(stdout);
      throw new Error(reported ? `opencode: ${reported}` : 'opencode boş yanıt verdi.');
    }
    return jsonArray(text);
  }

  return agyItems(
    await invokeAgy({
      ...exe,
      ...(options.model ? { model: options.model } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      schemaPath,
      prompt,
    }),
  );
}

/**
 * The glossary's single wording, when it is worth offering in place of an
 * opinion of the model's own: the model rejected the row without saying what it
 * would write, and the glossary has exactly one answer.
 */
function fallbackWording(submission: Submission, rejected: boolean): string | undefined {
  const fallback = submission.fallback;
  if (!rejected || !fallback || fallback.translation === submission.translation) return undefined;
  return fallback.translation;
}

/** The glossary plural that belongs with `wording`, when that wording is the glossary's. */
const wordingPluralFor = (submission: Submission, wording: string): string | undefined =>
  submission.fallback && submission.fallback.translation === wording
    ? submission.fallback.plural
    : undefined;

const BAD_NUMBERING =
  'Modelin yanıtındaki numaralandırma gönderilenle eşleşmedi; toplu yanıt güvenilmez sayıldı.';

/**
 * Match opinions back to submissions by the id that was sent — strictly.
 *
 * The mapping used to be positional and unguarded: a reply numbered 1..N instead
 * of 0..N-1 moved every verdict onto the next row, and this decides whether
 * somebody else's work is approved or rejected. So, like `reconcile` for
 * translations, a reply is trusted as a whole or not at all: an `i` that is not
 * an integer, is out of range or repeats, or a token `k` that does not equal the
 * one sent for that `i`, turns the WHOLE batch `unknown`. A submission the model
 * said nothing about (none of the above, just absent) stays `unknown` alone:
 * silence is not agreement.
 */
export function readOpinions(
  submissions: readonly Submission[],
  items: readonly unknown[],
): Judgement[] {
  const wholeBatch = (reason: string): Judgement[] =>
    submissions.map((submission) => ({
      id: submission.id,
      verdict: 'unknown',
      basis: 'model',
      reason,
    }));

  const byIndex = new Map<number, Opinion>();
  const seen = new Set<number>();
  for (const raw of items) {
    const item = raw as { i?: unknown; k?: unknown; ok?: unknown; why?: unknown; mine?: unknown } | null;
    if (typeof item !== 'object' || item === null) return wholeBatch(BAD_NUMBERING);
    const index = item.i;
    if (typeof index !== 'number' || !Number.isInteger(index)) return wholeBatch(BAD_NUMBERING);
    // Every integrity check runs before the item's `ok` is even looked at, and the
    // index is recorded as seen first: an item with a malformed `ok` must still
    // count, or a later duplicate of its index would go unnoticed.
    if (index < 0 || index >= submissions.length || seen.has(index)) {
      return wholeBatch(BAD_NUMBERING);
    }
    if (item.k !== echoToken(submissions[index]!, index)) return wholeBatch(BAD_NUMBERING);
    seen.add(index);
    if (typeof item.ok !== 'boolean') continue;
    byIndex.set(index, {
      i: index,
      k: item.k as string,
      ok: item.ok,
      ...(typeof item.why === 'string' ? { why: item.why } : {}),
      ...(typeof item.mine === 'string' ? { mine: item.mine } : {}),
    });
  }

  return submissions.map((submission, index) => {
    const opinion = byIndex.get(index);
    if (!opinion) {
      return {
        id: submission.id,
        verdict: 'unknown',
        basis: 'model',
        reason: 'Model bu dizge için yanıt vermedi.',
      };
    }
    const mine = opinion.mine ? unescapeEchoedQuotes(submission.source, opinion.mine) : undefined;
    const own = mine && mine !== submission.translation ? mine : undefined;
    const expected = own ?? (opinion.mine ? undefined : fallbackWording(submission, !opinion.ok));
    const proposal = expected
      ? proposalFor(submission, expected, own ? undefined : wordingPluralFor(submission, expected))
      : undefined;
    return {
      id: submission.id,
      verdict: opinion.ok ? 'agreed' : 'flagged',
      basis: 'model',
      reason: opinion.why?.trim() || (opinion.ok ? 'Kurallara uygun.' : 'Model kurallara uymadığını söylüyor.'),
      ...(expected ? { expected } : {}),
      ...(proposal ? { proposal } : {}),
    };
  });
}

/** The opinion alone, without the proposal derived from it. */
const forget = (judgement: Judgement): Judgement => {
  const { proposal: _derived, ...opinion } = judgement;
  return opinion;
};

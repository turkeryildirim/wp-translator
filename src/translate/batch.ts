import { refusalOf } from '../ai/translationMemory.ts';
import { UnreadableReply } from './types.ts';
import type { RequestItem, ResponseItem, TranslationContext, TranslationProvider } from './types.ts';

export interface BatchOptions {
  signal?: AbortSignal | undefined;
  /** Runs right before each request; throwing keeps it from going out. */
  beforeSend?: () => void;
  /** Handed every readable answer as it arrives, so none is paid for twice. */
  keep: (answers: readonly ResponseItem[]) => void;
}

/**
 * Ask for one batch, up to `attempts` times.
 *
 * What a damaged or incomplete reply does hold is kept and only the rest is asked
 * again. Items still without a readable answer at the end are `missing`; when
 * nothing at all could be read, or the tool itself failed, the batch fails.
 */
export async function askBatch(
  provider: TranslationProvider,
  request: { items: readonly RequestItem[]; context: TranslationContext },
  attempts: number,
  options: BatchOptions,
): Promise<{ answers: ResponseItem[]; missing: RequestItem[] }> {
  const { signal, beforeSend, keep } = options;
  const answers: ResponseItem[] = [];
  let left = request.items;
  let last: unknown;

  for (let n = 0; n < attempts; n += 1) {
    let reply: ResponseItem[] | undefined;
    try {
      beforeSend?.();
      reply = await provider.translate({ items: left, context: request.context }, signal);
    } catch (error) {
      last = error;
      if (error instanceof UnreadableReply && error.items.length > 0) {
        keep(error.items);
        answers.push(...error.items);
        const read = new Set(error.items.map((item) => item.i));
        left = left.filter((item) => !read.has(item.i));
      }
      // Retrying an aborted call would restart what the owner just stopped.
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) throw error;
    }
    if (reply) {
      // Outside the `try`: a failing write must not send a paid request again.
      keep(reply);
      return { answers: [...answers, ...reply], missing: [] };
    }
  }
  if (last instanceof UnreadableReply && answers.length > 0) return { answers, missing: [...left] };
  throw last;
}

/**
 * Show the model its own answers that the quality checks refuse, with the
 * reasons, and take the corrections that pass. Asked once per batch: an answer
 * that is still refused stays as it was first given, for the owner to see.
 */
export async function correctRefused(
  provider: TranslationProvider,
  request: { items: readonly RequestItem[]; context: TranslationContext },
  answers: readonly ResponseItem[],
  options: BatchOptions & { onFailure: (error: unknown, strings: number) => void },
): Promise<{ answers: ResponseItem[]; corrected: number }> {
  const { signal, beforeSend, keep, onFailure } = options;
  const byId = new Map(answers.map((answer) => [answer.i, answer]));
  const refused = request.items.flatMap((item) => {
    const answer = byId.get(item.i);
    const why = answer ? refusalOf(item, answer) : [];
    return answer && why.length > 0
      ? [{ ...item, wrong: answer.t, ...(answer.tp ? { wrongPlural: answer.tp } : {}), why: why.map((f) => f.message).join(' ') }]
      : [];
  });
  if (refused.length === 0) return { answers: [...answers], corrected: 0 };

  let reply: readonly ResponseItem[];
  try {
    beforeSend?.();
    reply = await provider.translate({ items: refused, context: { ...request.context, correcting: true } }, signal);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (!(error instanceof UnreadableReply) || error.items.length === 0) {
      // The first answers stand; a failed correction must not cost the batch.
      onFailure(error, refused.length);
      return { answers: [...answers], corrected: 0 };
    }
    reply = error.items;
  }

  const asked = new Map(refused.map((item) => [item.i, item]));
  const good = reply.filter((answer) => {
    const item = asked.get(answer.i);
    return item !== undefined && refusalOf(item, answer).length === 0;
  });
  keep(good);
  const corrected = new Map(good.map((answer) => [answer.i, answer]));
  return { answers: answers.map((answer) => corrected.get(answer.i) ?? answer), corrected: good.length };
}

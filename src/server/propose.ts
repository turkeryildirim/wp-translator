import type { Db } from '../db/open.ts';
import { collectTerms, type Term } from '../glossary/terminology.ts';
import { glossaryWordings, proposalFor, refusalFor } from '../judge/verdict.ts';
import { keyOf, recallItem, rememberItems, reshape, splitByMemory, type TranslationMemoryScope } from '../ai/translationMemory.ts';
import type { RequestItem, ResponseItem, TranslationProvider } from '../translate/types.ts';
import {
  ATTEMPTS,
  DEFAULT_CHUNK,
  DEFAULT_CHUNK_CHARS,
  MEMORY_SLICE,
  STAGGER_MS,
  attempt,
  chunk,
  inLanes,
  providerFor,
  splitRepeats,
  yieldToLoop,
  type TranslateOptions,
} from './translate.ts';
import { scopeFor } from './judge.ts';
import { binaryFor, lanesFor } from '../db/aiSettings.ts';
import { logMessage } from '../db/logs.ts';
import { ModelError, markLogged } from './errors.ts';
import { styleGuideFor } from './tags.ts';
import { developerNote } from '../translate/prompt.ts';
import { PoolClosed, throughPool, type Pool } from '../translate/pool.ts';

/** One string with no translation yet, as the review page presents it. */
export interface ProposeItem {
  /** GlotPress's original id, which is what the save route takes. */
  id: number;
  source: string;
  sourcePlural?: string;
  context?: string;
  /**
   * The unit's developer comments (`#.`), as GlotPress shows them. Optional, so
   * callers that do not send them (the userscript) keep working; sent to the
   * model as the request's note `n`, exactly as a translate run does.
   */
  comments?: string;
}

export interface ProposeRequest {
  /** e.g. `wp-themes/astra`. Picks the tags and the style guide; any project may be asked about. */
  projectPath?: string;
  /** Queue mode already checked exact glossary matches and wants memory/model only. */
  skipGlossary?: boolean;
  items: ProposeItem[];
}

export interface Proposal {
  id: number;
  /** A wording the quality checks passed. Absent when none is offered. */
  translation?: string;
  translationPlural?: string;
  /** Where it came from, so the row can say whether a human approved it. */
  from?: 'glossary' | 'memory' | 'model';
  /** Why nothing is offered, when nothing is. */
  reason?: string;
}

export interface ProposeResult {
  proposals: Proposal[];
  /** How many reached the model, after the glossary and memory. */
  asked: number;
  /** How many came from what the model had already said. */
  reused: number;
}

/**
 * Translate strings nobody has translated yet, for a page the owner is looking at.
 *
 * The same order of evidence as everywhere else: the glossary first, because a
 * human approved it upstream; then what the model has already been asked; then the
 * model. Nothing is offered that the quality checks refuse — a proposal is applied
 * to a live row on one click.
 */
export async function proposeTranslations(
  db: Db,
  request: ProposeRequest,
  options: TranslateOptions & { signal?: AbortSignal } = {},
): Promise<ProposeResult> {
  const { projectId, tagIds } = scopeFor(db, request.projectPath);
  const settled = new Map<number, Proposal>();
  const open: ProposeItem[] = [];

  for (const item of request.items) {
    const fromGlossary = request.skipGlossary ? null : glossaryProposal(db, item, tagIds);
    if (fromGlossary) settled.set(item.id, fromGlossary);
    else open.push(item);
  }

  let asked = 0;
  let reused = 0;
  let engineName: string = options.engine ?? 'opencode';

  if (open.length > 0) {
    const styleGuide = styleGuideFor(db, projectId);
    const items: RequestItem[] = open.map((item, index) => {
      // The body is untrusted JSON: only a string is a comment.
      const note = developerNote(typeof item.comments === 'string' ? item.comments : undefined);
      return {
        i: index,
        s: item.source,
        ...(item.sourcePlural ? { p: item.sourcePlural } : {}),
        ...(item.context ? { c: item.context } : {}),
        ...(note ? { n: note } : {}),
      };
    });

    const engine = options.engine ?? 'opencode';
    const binary = options.binary ?? binaryFor(db, engine);
    const { pool, priority = 0 } = options;
    const lanes = pool?.lanes ?? options.lanes ?? lanesFor(db, engine);
    const providerForLane = (): TranslationProvider =>
      options.provider ?? providerFor({ ...options, ...(binary ? { binary } : {}) }, () => {});
    engineName = providerForLane().name;
    const scopeWith = (terms: Term[]): TranslationMemoryScope => ({
      context: { styleGuide, terms },
      provider: engineName,
      model: options.model ?? null,
      agent: options.agent,
    });

    // Everything memory already answers is taken out before batching, so the
    // batches that reach the model are full.
    const fromMemory = async (pool: readonly RequestItem[]): Promise<RequestItem[]> => {
      const rest: RequestItem[] = [];
      for (let at = 0; at < pool.length; at += MEMORY_SLICE) {
        await yieldToLoop();
        options.signal?.throwIfAborted();
        db.transaction(() => {
          for (const item of pool.slice(at, at + MEMORY_SLICE)) {
            const answer = recallItem(db, projectId, item, scopeWith([]));
            if (!answer) rest.push(item);
            else {
              reused += 1;
              settled.set(open[item.i]!.id, judgeWording(open[item.i]!, answer, 'memory'));
            }
          }
        })();
      }
      return rest;
    };

    let failure: { problem: unknown } | undefined;
    const sendAll = async (questions: readonly RequestItem[]): Promise<void> => {
      const batches = chunk(
        questions.map((item) => ({ msgid: item.s, msgidPlural: item.p ?? null, item })),
        options.chunkSize ?? DEFAULT_CHUNK,
        options.chunkChars ?? DEFAULT_CHUNK_CHARS,
      ).map((batch) => batch.map((entry) => entry.item));

      await inLanes(
        batches,
        {
          lanes,
          staggerMs: pool ? 0 : (options.staggerMs ?? STAGGER_MS),
          signal: options.signal,
          halted: () => failure !== undefined,
        },
        () => {
          const send = providerForLane();
          return async (batch) => {
            try {
              let memoryScope = scopeWith([]);
              await throughPool({ pool, priority, signal: options.signal, keyOf }, batch, {
                lookup: (left) => {
                  memoryScope = scopeWith(
                    collectTerms(db, projectId, left.flatMap((item) => (item.p ? [item.s, item.p] : [item.s]))),
                  );
                  const memory = splitByMemory(db, left, memoryScope);
                  reused += memory.known.size;
                  for (const [index, answer] of memory.known) {
                    settled.set(open[index]!.id, judgeWording(open[index]!, answer, 'memory'));
                  }
                  return memory.ask;
                },
                send: async (toAsk) => {
                  asked += toAsk.length;
                  const answers = await ask(db, projectId, toAsk, batch, memoryScope, send, request.projectPath, options.signal, pool);
                  for (const answer of answers) {
                    const item = open[answer.i];
                    if (item) settled.set(item.id, judgeWording(item, answer, 'model'));
                  }
                },
              });
            } catch (problem) {
              // Held until the requests still out have come back.
              failure ??= { problem };
            }
          };
        },
      );
      if (failure) throw failure.problem;
      options.signal?.throwIfAborted();
    };

    // A question asked twice is paid for once: the repeats wait for the first.
    const { leaders, followers } = splitRepeats(await fromMemory(items), keyOf);
    await sendAll(leaders);
    await sendAll(await fromMemory(followers));
  }

  const proposals = request.items.map(
    (item) => settled.get(item.id) ?? { id: item.id, reason: 'Karşılık bulunamadı.' },
  );

  // Every unit the AI side answered is recorded, in one transaction. The glossary's
  // own proposals are not AI work and are not logged.
  const insert = db.prepare(
    `INSERT INTO system_logs (level, category, message, details) VALUES ('info', 'propose', ?, ?)`,
  );
  const model = options.model ?? null;
  db.transaction(() => {
    for (const proposal of proposals) {
      if (!proposal.translation || (proposal.from !== 'memory' && proposal.from !== 'model')) continue;
      const item = request.items.find((candidate) => candidate.id === proposal.id)!;
      const source = item.source.length > 80 ? `${item.source.slice(0, 80)}…` : item.source;
      insert.run(
        `AI önerisi #${item.id} (${engineName}/${model ?? 'varsayılan model'}, ${proposal.from === 'memory' ? 'AI hafızası' : 'model'}, ${request.projectPath ?? 'proje belirtilmedi'}): ${source} → ${proposal.translation.length > 80 ? `${proposal.translation.slice(0, 80)}…` : proposal.translation}`,
        JSON.stringify(
          {
            unitId: item.id,
            projectId,
            projectPath: request.projectPath ?? null,
            source: item.source,
            sourcePlural: item.sourcePlural ?? null,
            result: proposal.translation,
            resultPlural: proposal.translationPlural ?? null,
            engine: engineName,
            model,
            origin: proposal.from,
          },
          null,
          2,
        ),
      );
    }
  })();

  return { proposals, asked, reused };
}

/**
 * Ask the provider for one chunk, retrying it as a translate run does.
 *
 * A failure of the last attempt is recorded in `system_logs` and thrown as a `ModelError`, so the caller is told the
 * model failed rather than being handed an empty result the page would show as
 * "no match found". The answers of chunks that did succeed are already in the
 * model's memory, so a retry does not pay for them again.
 */
async function ask(
  db: Db,
  projectId: number,
  toAsk: readonly RequestItem[],
  original: readonly RequestItem[],
  memoryScope: TranslationMemoryScope,
  send: TranslationProvider,
  projectPath: string | undefined,
  signal?: AbortSignal,
  pool?: Pool,
): Promise<ResponseItem[]> {
  try {
    const reply = await attempt(
      ATTEMPTS,
      async () => {
        signal?.throwIfAborted();
        pool?.assertOpen();
        return send.translate({ items: toAsk, context: memoryScope.context }, signal);
      },
      signal,
    );
    rememberItems(db, projectId, toAsk, reply, memoryScope);
    return reshape(original, reply);
  } catch (problem) {
    if (signal?.aborted || problem instanceof PoolClosed) throw problem;

    const reason = problem instanceof Error ? problem.message : String(problem);
    // Closed before the claim ends, so whoever waits for it does not ask again.
    pool?.fail(reason);
    const model = memoryScope.model ?? 'varsayılan model';
    logMessage(db, {
      level: 'error',
      category: 'propose',
      message: `Çeviri önerisi alınamadı (${send.name}/${model}, proje: ${projectPath ?? 'belirtilmedi'}): ${reason}`,
      details: { engine: send.name, model: memoryScope.model, projectPath, strings: toAsk.length, error: reason },
    });
    throw markLogged(
      new ModelError(`Çeviri önerisi alınamadı (${send.name}/${model}): ${reason}`, send.name, memoryScope.model, reason),
    );
  }
}

/** The glossary's own wording, when it holds exactly one and the checks pass it. */
function glossaryProposal(db: Db, item: ProposeItem, tagIds: readonly number[]): Proposal | null {
  const submission = { id: item.id, source: item.source, translation: '', ...pluralOf(item) };
  const known = glossaryWordings(db, submission, tagIds);
  if (known.length !== 1) return null;

  const wording = known[0]!;
  const translation = proposalFor(submission, wording.translation, wording.plural ?? undefined);
  if (!translation) return null;

  return {
    id: item.id,
    translation,
    ...(wording.plural ? { translationPlural: wording.plural } : {}),
    from: 'glossary',
  };
}

/** A wording is only offered when the checks pass it; otherwise they say why. */
function judgeWording(
  item: ProposeItem,
  answer: ResponseItem,
  from: 'memory' | 'model',
): Proposal {
  const submission = { id: item.id, source: item.source, translation: '', ...pluralOf(item) };
  const refusal = refusalFor(submission, answer.t, answer.tp);

  if (refusal) return { id: item.id, reason: refusal };

  return {
    id: item.id,
    translation: answer.t,
    ...(answer.tp ? { translationPlural: answer.tp } : {}),
    from,
  };
}

/** The plural half of a source, spread into a submission only when there is one. */
const pluralOf = (item: ProposeItem) =>
  item.sourcePlural ? { sourcePlural: item.sourcePlural } : {};

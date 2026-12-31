import type { Db } from '../db/open.ts';
import { judgeSubmissions, scopeFor } from './judge.ts';
import { peek, proposeTranslations, type Proposal, type TargetAnswers } from './propose.ts';
import { keyOf, readsAs } from '../ai/translationMemory.ts';
import type { Engine } from './translate.ts';
import type { TranslationProvider } from '../translate/types.ts';
import type { Pool } from '../translate/pool.ts';
import { sameTranslation } from '../text/wording.ts';
import { isDecided, judgeLocally, type Judgement, type Submission } from '../judge/verdict.ts';

export interface PendingResolverOptions {
  engine?: Engine;
  model?: string;
  agent?: string;
  provider?: TranslationProvider;
  signal?: AbortSignal;
  /** Proposal requests out at once; defaults to the engine's setting. */
  lanes?: number;
  staggerMs?: number;
  /** Shared request slots of a completer run. */
  pool?: Pool;
  priority?: number;
  /** What was already asked for this target (queue). */
  answers?: TargetAnswers;
  /** Ask the model nothing: rows that would need it get no judgement. */
  answersOnly?: boolean;
}

/** The fields of a submission that make up the question put to the model. */
const question = (item: Submission) => ({
  id: item.id,
  source: item.source,
  ...(item.sourcePlural ? { sourcePlural: item.sourcePlural } : {}),
  ...(item.context ? { context: item.context } : {}),
});

/**
 * Whether only this run's own, not yet reported answer makes memory agree with
 * this row. Asked without looking ahead, memory would not have held it yet, so
 * the row goes the way it would have: to the proposal path.
 */
const onlyOwnAnswer = (answers: TargetAnswers | undefined, item: Submission): boolean => {
  const question = {
    i: 0,
    s: item.source,
    ...(item.sourcePlural ? { p: item.sourcePlural } : {}),
    ...(item.context ? { c: item.context } : {}),
  };
  const entry = answers?.get(keyOf(question));
  return (
    entry !== undefined &&
    !entry.reported &&
    !entry.before.some((stored) => readsAs(question, stored, item.translation, item.translationPlural))
  );
};

/**
 * The rows the local stage of `resolvePendingSubmissions` leaves to the proposal
 * path, without counting a memory row as used. For filling caches ahead of time.
 */
export function unsettledLocally(db: Db, projectPath: string, items: readonly Submission[]): Submission[] {
  const { tagIds } = scopeFor(db, projectPath);
  return peek(db, () =>
    items.filter((item) => {
      const local = judgeLocally(db, { ...item }, tagIds);
      return !local || !isDecided(local);
    }),
  );
}

/** `unsettledLocally`'s rows as `proposeTranslations` takes them. */
export const proposalItems = (items: readonly Submission[]) => items.map(question);

export interface PendingResolution {
  judgements: Judgement[];
  /** Proposal details keyed by the submission id; completion needs plural text too. */
  proposals: Map<number, Proposal>;
  asked: number;
  reused: number;
  unreachable?: string;
}

/**
 * Shared pending/fuzzy decision path for the queue and project completion.
 *
 * Local checks and exact local authorities run first. Only unresolved rows go
 * through the proposal path, which itself is Sözlük/Terim Bankası, AI memory,
 * then the selected model. This function decides wording agreement only; it
 * never approves, saves, rejects or publishes anything.
 */
export async function resolvePendingSubmissions(
  db: Db,
  request: { projectPath: string; items: Submission[] },
  options: PendingResolverOptions = {},
): Promise<PendingResolution> {
  const judged = await judgeSubmissions(
    db,
    { projectPath: request.projectPath, localOnly: true, items: request.items },
    options,
  );
  const local = {
    ...judged,
    judgements: judged.judgements.map((judgement) => {
      const item = request.items.find((candidate) => candidate.id === judgement.id)!;
      return judgement.basis === 'memory' && judgement.verdict === 'agreed' && onlyOwnAnswer(options.answers, item)
        ? { id: judgement.id, verdict: 'unknown' as const, basis: 'model' as const, reason: 'Karar verilemedi.' }
        : judgement;
    }),
  };
  const proposals = new Map<number, Proposal>();
  const unresolved = request.items.filter((item) => local.judgements.find((judgement) => judgement.id === item.id)?.verdict === 'unknown');

  if (unresolved.length > 0) {
    const proposed = await proposeTranslations(
      db,
      {
        projectPath: request.projectPath,
        skipGlossary: true,
        items: proposalItems(unresolved),
      },
      {
        ...(options.engine ? { engine: options.engine } : {}),
        ...(options.model ? { model: options.model } : {}),
        ...(options.agent ? { agent: options.agent } : {}),
        ...(options.provider ? { provider: options.provider } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.pool ? { pool: options.pool } : {}),
        ...(options.priority !== undefined ? { priority: options.priority } : {}),
        ...(options.lanes ? { lanes: options.lanes } : {}),
        ...(options.staggerMs !== undefined ? { staggerMs: options.staggerMs } : {}),
        ...(options.answers ? { answers: options.answers } : {}),
        ...(options.answersOnly ? { answersOnly: true } : {}),
      },
    );
    const unanswered = new Set(proposed.unanswered);
    for (const proposal of proposed.proposals) proposals.set(proposal.id, proposal);

    const judgements = local.judgements.filter((judgement) => !unanswered.has(judgement.id)).map((judgement) => {
      if (judgement.verdict !== 'unknown') return judgement;
      const item = request.items.find((candidate) => candidate.id === judgement.id)!;
      const proposal = proposals.get(judgement.id);
      // No answer is no disagreement: the row stays undecided and is left alone.
      if (proposal?.noAnswer) return { ...judgement, reason: 'Modelden okunabilir yanıt alınamadı.' };
      // Owner decision: neither is an answer our own checks refuse.
      if (proposal && proposal.translation === undefined) {
        return { ...judgement, reason: `AI önerisi kontrole takıldı, karşılaştırma yapılamadı: ${proposal.reason ?? ''}` };
      }
      if (
        proposal?.translation !== undefined &&
        sameTranslation(
          { translation: proposal.translation, translationPlural: proposal.translationPlural },
          { translation: item.translation, translationPlural: item.translationPlural },
        )
      ) {
        return {
          id: judgement.id,
          verdict: 'agreed' as const,
          basis: proposal.from === 'memory' ? ('memory' as const) : ('model' as const),
          reason: 'AI önerisi gönderilen çeviriyle aynı.',
        };
      }
      return {
        id: judgement.id,
        verdict: 'flagged' as const,
        basis: proposal?.from === 'memory' ? ('memory' as const) : ('model' as const),
        reason: proposal?.reason ?? 'AI önerisi gönderilen çeviriyle eşleşmedi.',
        ...(proposal?.translation ? { proposal: proposal.translation } : {}),
      };
    });
    return {
      judgements,
      proposals,
      asked: proposed.asked,
      reused: proposed.reused,
      ...(local.unreachable ? { unreachable: local.unreachable } : {}),
    };
  }

  return {
    judgements: local.judgements,
    proposals,
    asked: 0,
    reused: 0,
    ...(local.unreachable ? { unreachable: local.unreachable } : {}),
  };
}

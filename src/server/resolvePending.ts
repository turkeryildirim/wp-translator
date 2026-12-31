import type { Db } from '../db/open.ts';
import { judgeSubmissions } from './judge.ts';
import { proposeTranslations, type Proposal } from './propose.ts';
import type { Engine } from './translate.ts';
import type { TranslationProvider } from '../translate/types.ts';
import type { Pool } from '../translate/pool.ts';
import { sameTranslation } from '../text/wording.ts';
import type { Judgement, Submission } from '../judge/verdict.ts';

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
}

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
  const local = await judgeSubmissions(
    db,
    { projectPath: request.projectPath, localOnly: true, items: request.items },
    options,
  );
  const proposals = new Map<number, Proposal>();
  const unresolved = request.items.filter((item) => local.judgements.find((judgement) => judgement.id === item.id)?.verdict === 'unknown');

  if (unresolved.length > 0) {
    const proposed = await proposeTranslations(
      db,
      {
        projectPath: request.projectPath,
        skipGlossary: true,
        items: unresolved.map((item) => ({
          id: item.id,
          source: item.source,
          ...(item.sourcePlural ? { sourcePlural: item.sourcePlural } : {}),
          ...(item.context ? { context: item.context } : {}),
        })),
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
      },
    );
    for (const proposal of proposed.proposals) proposals.set(proposal.id, proposal);

    const judgements = local.judgements.map((judgement) => {
      if (judgement.verdict !== 'unknown') return judgement;
      const item = request.items.find((candidate) => candidate.id === judgement.id)!;
      const proposal = proposals.get(judgement.id);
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

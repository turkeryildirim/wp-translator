import type { Db } from '../db/open.ts';
import { collectTerms } from '../glossary/terminology.ts';
import { askModel } from '../judge/ask.ts';
import {
  isDecided,
  judgeLocally,
  type Judgement,
  type OpenSubmission,
  type Submission,
} from '../judge/verdict.ts';
import { defaultTagId } from './sources.ts';
import { styleGuideFor } from './tags.ts';
import type { AskOptions } from '../judge/ask.ts';

export interface JudgeRequest {
  /** e.g. `wp-themes/phlox`. Used to pick the tags; any project may be judged. */
  projectPath?: string;
  /** Do not ask the model; return local exact/check decisions and unknown for the rest. */
  localOnly?: boolean;
  items: Submission[];
}

export interface JudgeResult {
  judgements: Judgement[];
  /** How many actually reached the model, after the checks, the glossary and memory. */
  asked: number;
  /** How many came from what the model had already said. */
  reused: number;
  /** Why the provider could not be asked, where none of the rows reached it. */
  unreachable?: string;
}

/**
 * Decide what to do with translations somebody else submitted.
 *
 * The cheap evidence goes first: a quality check that fails settles it, and so
 * does the glossary already holding this wording. Only what is left is put to
 * the model, and only once — repeats come from `ai_memory`.
 */
export async function judgeSubmissions(
  db: Db,
  request: JudgeRequest,
  options: AskOptions = {},
): Promise<JudgeResult> {
  const { projectId, tagIds } = scopeFor(db, request.projectPath);
  const settled = new Map<number, Judgement>();
  const open: OpenSubmission[] = [];

  for (const item of request.items) {
    // Rebuilt field by field: `evidence` and `fallback` are the local stage's to
    // set, never a request's — they steer the model and the proposal.
    const plain: OpenSubmission = {
      id: item.id,
      source: item.source,
      ...(item.sourcePlural ? { sourcePlural: item.sourcePlural } : {}),
      ...(item.context ? { context: item.context } : {}),
      translation: item.translation,
      ...(item.translationPlural ? { translationPlural: item.translationPlural } : {}),
    };
    const local = judgeLocally(db, plain, tagIds);
    if (local && isDecided(local)) {
      settled.set(item.id, local);
      continue;
    }
    open.push({
      ...plain,
      ...(local ? { evidence: local.evidence } : {}),
      ...(local?.fallback ? { fallback: local.fallback } : {}),
    });
  }

  let asked = 0;
  let unreachable: string | undefined;
  if (open.length > 0 && !request.localOnly) {
    const styleGuide = styleGuideFor(db, projectId);
    const terms = collectTerms(db, projectId, open.flatMap((item) => (item.sourcePlural ? [item.source, item.sourcePlural] : [item.source])));
    const answered = await askModel(db, open, { styleGuide, terms }, options);
    asked = answered.asked;
    unreachable = answered.unreachable;
    for (const judgement of answered.judgements) settled.set(judgement.id, judgement);
  }

  return {
    judgements: request.items.map(
      (item) =>
        settled.get(item.id) ?? {
          id: item.id,
          verdict: 'unknown',
          basis: 'model',
          reason: 'Karar verilemedi.',
        },
    ),
    asked,
    reused: request.localOnly ? 0 : open.length - asked,
    ...(unreachable ? { unreachable } : {}),
  };
}

/**
 * Which tags and which project's rules apply.
 *
 * A project the owner never imported is still judgeable: it falls back to the
 * default tag and the general style guide, which is what a first pass over
 * somebody else's queue needs.
 */
export function scopeFor(db: Db, projectPath?: string): { projectId: number; tagIds: number[] } {
  const project = projectPath
    ? (db
        .prepare(`SELECT id FROM projects WHERE project_path = ?`)
        .get(projectPath) as { id: number } | undefined)
    : undefined;

  if (project) {
    const tagIds = db
      .prepare(`SELECT tag_id FROM project_tags WHERE project_id = ?`)
      .all(project.id)
      .map((row) => (row as { tag_id: number }).tag_id);
    if (tagIds.length > 0) {
      return { projectId: project.id, tagIds: [...new Set([...tagIds, defaultTagId(db)])] };
    }
  }

  // Hierarchy for remote or unimported projects
  const tagsSet = new Set<number>([defaultTagId(db)]);
  if (projectPath) {
    if (projectPath.startsWith('wp-plugins/')) {
      const pluginTag = db.prepare(`SELECT id FROM tags WHERE name = 'plugin'`).get() as { id: number } | undefined;
      if (pluginTag) tagsSet.add(pluginTag.id);
    } else if (projectPath.startsWith('wp-themes/')) {
      const themeTag = db.prepare(`SELECT id FROM tags WHERE name = 'theme'`).get() as { id: number } | undefined;
      if (themeTag) tagsSet.add(themeTag.id);
    }
    if (projectPath.includes('woocommerce') || projectPath.includes('wc-')) {
      const wooTag = db.prepare(`SELECT id FROM tags WHERE name = 'woo'`).get() as { id: number } | undefined;
      if (wooTag) tagsSet.add(wooTag.id);
    }
  }

  return { projectId: project?.id ?? 0, tagIds: Array.from(tagsSet) };
}

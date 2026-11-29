import type { Db } from '../db/open.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { defaultTagId } from './sources.ts';

export interface MergePreview {
  /** Rows that move without conflict. */
  moving: number;
  /** Rows the target already has under the same key (the target's row survives). */
  colliding: number;
  projects: number;
  sources: number;
  /**
   * `none` when no merged tag has a style guide, `merged` when the target's text
   * now also carries the merged tags' texts. Nothing is ever dropped.
   */
  styleGuide: 'none' | 'merged';
}

export type MergePolicy = 'keep-target' | 'take-source';

export interface MergeResult extends MergePreview {
  policy: MergePolicy;
  /** The tag everything was merged into (created by the merge when a name was given). */
  targetId: number;
  /** How many tags were merged away. */
  merged: number;
}

/** The target of a merge: an existing tag, or a new name created empty first. */
export type MergeTarget = number | { name: string };

/**
 * Turkish-aware normalisation. SQLite's `NOCASE` folds ASCII only, so the
 * collation is a second line of defence and this is the first.
 */
export function normaliseTagName(name: string): string {
  return name.trim().toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ');
}

const clashMessage = (name: string): string =>
  `"${name}" adında bir etiket zaten var. Başka bir ad seçin.`;

function tagIdByName(db: Db, name: string): number | undefined {
  return (db.prepare(`SELECT id FROM tags WHERE name = ?`).get(name) as { id: number } | undefined)?.id;
}

export function createTag(db: Db, name: string): number {
  const normalised = normaliseTagName(name);
  if (!normalised) throw badRequest('Etiketin bir adı olmalı.');
  if (tagIdByName(db, normalised) !== undefined) throw badRequest(clashMessage(normalised));

  return Number(db.prepare(`INSERT INTO tags (name) VALUES (?)`).run(normalised).lastInsertRowid);
}

export function renameTag(db: Db, id: number, name: string): void {
  const normalised = normaliseTagName(name);
  if (!normalised) throw badRequest('Etiketin bir adı olmalı.');
  requireTag(db, id);
  const clash = tagIdByName(db, normalised);
  if (clash !== undefined && clash !== id) throw badRequest(clashMessage(normalised));
  db.prepare(`UPDATE tags SET name = ? WHERE id = ?`).run(normalised, id);
}

export interface DeleteTagResult {
  /** Translation projects that lost the tag. */
  detachedProjects: number;
  /** Sözlük rows (pos IS NOT NULL) that moved to the default tag. */
  movedEntries: number;
  /** Sözlük rows dropped because the default tag already had the same row. */
  droppedDuplicates: number;
}

/**
 * Delete a tag that only translation projects use.
 *
 * Projects lose the tag, its style rule goes, and Sözlük rows (`pos IS NOT NULL`)
 * move to the default tag (the existing default-tag row wins a collision). A tag
 * a trusted source or a Terim Bankası row (`pos IS NULL`) still uses is refused
 * with 409: deleting it would orphan imported entries.
 */
export function deleteTag(db: Db, id: number): DeleteTagResult {
  requireTag(db, id);

  return db.transaction((): DeleteTagResult => {
    const sourceCount = countLinks(db, 'trusted_source_tags', id);
    const memoryCount = (
      db
        .prepare(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ? AND pos IS NULL`)
        .get(id) as { n: number }
    ).n;
    if (sourceCount > 0 || memoryCount > 0) {
      const used: string[] = [];
      if (sourceCount > 0) used.push(`${sourceCount} güvenilir proje`);
      if (memoryCount > 0) used.push(`${memoryCount} Terim Bankası girdisi`);
      throw conflict(
        `Bu etiket silinemez: ${used.join(' ve ')} bu etiketi kullanıyor. ` +
          `Girdileri korumak için "Etiketleri Birleştir"i kullanın.`,
      );
    }

    const termCount = (
      db
        .prepare(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ? AND pos IS NOT NULL`)
        .get(id) as { n: number }
    ).n;
    const detachedProjects = countLinks(db, 'project_tags', id);

    let movedEntries = 0;
    let droppedDuplicates = 0;
    if (termCount > 0) {
      // The default tag is the tag being deleted: its rows go to the next tag.
      let target = defaultTagId(db);
      if (target === id) {
        const other = db
          .prepare(`SELECT id FROM tags WHERE id != ? ORDER BY id LIMIT 1`)
          .get(id) as { id: number } | undefined;
        if (!other) {
          throw conflict('Bu, tek etiket ve Sözlük girdileri taşınacak başka etiket yok.');
        }
        target = other.id;
      }
      const colliding = moveEntries(db, id, target, 'keep-target');
      droppedDuplicates = colliding;
      movedEntries = termCount - colliding;
    }

    db.prepare(`DELETE FROM project_tags WHERE tag_id = ?`).run(id);
    db.prepare(`DELETE FROM style_rules WHERE tag_id = ?`).run(id);
    db.prepare(`DELETE FROM tags WHERE id = ?`).run(id);
    return { detachedProjects, movedEntries, droppedDuplicates };
  })();
}

/**
 * Pairs of entries, one in each tag, that the glossary's unique indexes would not
 * let sit side by side — which is the only thing a merge may call a collision.
 *
 * Memory rows (`pos IS NULL`) are unique on source, translation and plural form;
 * term rows (`pos IS NOT NULL`) on source, part of speech and translation. Two
 * entries with the same source and different wording are two readings, not a
 * duplicate, and both move.
 */
const COLLISION_PAIRS = `
  SELECT s.id AS fromEntry, t.id AS toEntry
    FROM glossary_entries s
    JOIN glossary_entries t
      ON t.tag_id = @to
     AND t.source_hash = s.source_hash
     AND t.translation = s.translation
     AND ((s.pos IS NULL AND t.pos IS NULL
           AND ifnull(t.translation_plural, '') = ifnull(s.translation_plural, ''))
       OR (s.pos IS NOT NULL AND t.pos = s.pos))
   WHERE s.tag_id = @from`;

function requireTag(db: Db, id: number): void {
  if (!db.prepare(`SELECT 1 FROM tags WHERE id = ?`).get(id)) {
    throw notFound(`Etiket bulunamadı (${id}).`);
  }
}

/**
 * Move every glossary row of one tag onto another.
 *
 * Rows that would not break a unique index move across. Where both tags hold the
 * same entry, one row survives — always the target's row, so nothing that points
 * at it has to change — and everything pointing at the other (source vouches,
 * contexts, the units it filled) is moved onto the survivor before the duplicate
 * goes. `policy` decides whose note, origin and official flag the survivor
 * carries. Returns how many rows collided.
 */
function moveEntries(db: Db, fromId: number, toId: number, policy: MergePolicy): number {
  const pairs = db
    .prepare(COLLISION_PAIRS)
    .all({ from: fromId, to: toId }) as { fromEntry: number; toEntry: number }[];

  const moveVouches = db.prepare(
    `INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id)
     SELECT @keep, trusted_source_id, translation, last_seen_sync_id
       FROM glossary_entry_sources WHERE entry_id = @drop
     ON CONFLICT (entry_id, trusted_source_id) DO UPDATE SET
       last_seen_sync_id = max(excluded.last_seen_sync_id,
                               glossary_entry_sources.last_seen_sync_id)`,
  );
  const moveContexts = db.prepare(
    `INSERT OR IGNORE INTO glossary_entry_contexts (entry_id, msgctxt)
     SELECT @keep, msgctxt FROM glossary_entry_contexts WHERE entry_id = @drop`,
  );
  const moveUnits = db.prepare(
    `UPDATE translation_units SET glossary_entry_id = @keep WHERE glossary_entry_id = @drop`,
  );
  const takeAttributes = db.prepare(
    `UPDATE glossary_entries
        SET note = (SELECT note FROM glossary_entries WHERE id = @drop),
            origin = (SELECT origin FROM glossary_entries WHERE id = @drop),
            is_official = (SELECT is_official FROM glossary_entries WHERE id = @drop),
            updated_at = datetime('now')
      WHERE id = @keep`,
  );
  const drop = db.prepare(`DELETE FROM glossary_entries WHERE id = ?`);

  for (const pair of pairs) {
    const ids = { keep: pair.toEntry, drop: pair.fromEntry };
    moveVouches.run(ids);
    moveContexts.run(ids);
    moveUnits.run(ids);
    if (policy === 'take-source') takeAttributes.run(ids);
    drop.run(pair.fromEntry);
  }

  // Nothing left in the source tag collides, so the move cannot break an index.
  db.prepare(`UPDATE glossary_entries SET tag_id = ? WHERE tag_id = ?`).run(toId, fromId);
  return pairs.length;
}

/** Thrown by a preview to roll its trial merge back; carries the result out. */
class PreviewDone extends Error {
  result: MergeResult;
  constructor(result: MergeResult) {
    super('preview');
    this.result = result;
  }
}

/** The merge itself. Must run inside a transaction. */
function runMerge(
  db: Db,
  from: readonly number[],
  to: MergeTarget,
  policy: MergePolicy,
): MergeResult {
  const fromIds = [...new Set(from)];
  if (fromIds.length === 0) throw badRequest('Birleştirilecek en az bir etiket seçin.');
  for (const id of fromIds) requireTag(db, id);

  let toId: number;
  if (typeof to === 'number') {
    requireTag(db, to);
    toId = to;
  } else {
    // Created empty here, inside the same transaction, so a failed merge leaves no stray tag.
    toId = createTag(db, to.name);
  }
  if (fromIds.includes(toId)) {
    throw badRequest('Hedef etiket, birleştirilecek etiketler arasında olamaz.');
  }

  const guideOf = db.prepare(`SELECT body FROM style_rules WHERE tag_id = ?`);
  const nameOf = db.prepare(`SELECT name FROM tags WHERE id = ?`);
  const projectIds = new Set<number>();
  const sourceIds = new Set<number>();
  let total = 0;
  let colliding = 0;
  const appended: string[] = [];

  for (const id of fromIds) {
    total += (
      db.prepare(`SELECT count(*) AS n FROM glossary_entries WHERE tag_id = ?`).get(id) as {
        n: number;
      }
    ).n;
    colliding += moveEntries(db, id, toId, policy);

    for (const row of db.prepare(`SELECT project_id AS id FROM project_tags WHERE tag_id = ?`).all(id) as {
      id: number;
    }[]) {
      projectIds.add(row.id);
    }
    for (const row of db
      .prepare(`SELECT trusted_source_id AS id FROM trusted_source_tags WHERE tag_id = ?`)
      .all(id) as { id: number }[]) {
      sourceIds.add(row.id);
    }

    const text = ((guideOf.get(id) as { body: string } | undefined)?.body ?? '').trim();
    if (text) {
      const name = (nameOf.get(id) as { name: string }).name;
      appended.push(`## ${name} (birleştirilen etiket)\n\n${text}`);
    }
  }

  const addProject = db.prepare(`INSERT OR IGNORE INTO project_tags (project_id, tag_id) VALUES (?, ?)`);
  const addSource = db.prepare(
    `INSERT OR IGNORE INTO trusted_source_tags (trusted_source_id, tag_id) VALUES (?, ?)`,
  );
  for (const id of projectIds) addProject.run(id, toId);
  for (const id of sourceIds) addSource.run(id, toId);

  // The target's text first, then each merged tag's text under a line naming it.
  if (appended.length > 0) {
    const own = ((guideOf.get(toId) as { body: string } | undefined)?.body ?? '').trim();
    saveStyleRule(db, toId, [own, ...appended].filter(Boolean).join('\n\n'));
  }

  for (const id of fromIds) {
    // Deleting the tag cascades its project/source links; the style rule goes explicitly.
    db.prepare(`DELETE FROM style_rules WHERE tag_id = ?`).run(id);
    db.prepare(`DELETE FROM tags WHERE id = ?`).run(id);
  }

  return {
    moving: total - colliding,
    colliding,
    projects: projectIds.size,
    sources: sourceIds.size,
    styleGuide: appended.length > 0 ? 'merged' : 'none',
    policy,
    targetId: toId,
    merged: fromIds.length,
  };
}

const asList = (from: number | readonly number[]): readonly number[] =>
  typeof from === 'number' ? [from] : from;

/**
 * What a merge would do, so the owner sees the collision count before choosing.
 * It runs the real merge inside a transaction and rolls it back, so the numbers
 * are exact even when the merged tags collide with each other or the target is new.
 */
export function previewMerge(
  db: Db,
  from: number | readonly number[],
  to: MergeTarget,
  policy: MergePolicy = 'keep-target',
): MergePreview {
  try {
    db.transaction(() => {
      throw new PreviewDone(runMerge(db, asList(from), to, policy));
    })();
  } catch (error) {
    if (error instanceof PreviewDone) {
      const { moving, colliding, projects, sources, styleGuide } = error.result;
      return { moving, colliding, projects, sources, styleGuide };
    }
    throw error;
  }
  throw new Error('unreachable');
}

/**
 * Merge one or more tags into a target (an existing tag or a new name), in one
 * transaction. Projects and trusted sources are reassigned, glossary rows move
 * as described at `moveEntries`, and style-guide texts are concatenated: the
 * target's first, then each merged tag's under a line naming it. The merged tags
 * are deleted.
 */
export function mergeTags(
  db: Db,
  from: number | readonly number[],
  to: MergeTarget,
  policy: MergePolicy = 'keep-target',
): MergeResult {
  return db.transaction(() => runMerge(db, asList(from), to, policy))();
}

export interface StyleRule {
  tagId: number | null;
  tagName: string | null;
  body: string;
  updatedAt: string | null;
}

/** The general guide plus one per tag, each a free-text field. */
export function listStyleRules(db: Db): StyleRule[] {
  return db
    .prepare(
      `SELECT s.tag_id AS tagId, t.name AS tagName, s.body, s.updated_at AS updatedAt
         FROM style_rules s LEFT JOIN tags t ON t.id = s.tag_id
        ORDER BY s.tag_id IS NOT NULL, t.name`,
    )
    .all() as StyleRule[];
}

export function saveStyleRule(db: Db, tagId: number | null, body: string): void {
  const existing = db
    .prepare(`SELECT id FROM style_rules WHERE ifnull(tag_id, -1) = ifnull(?, -1)`)
    .get(tagId) as { id: number } | undefined;

  if (existing) {
    db.prepare(`UPDATE style_rules SET body = ?, updated_at = datetime('now') WHERE id = ?`).run(
      body,
      existing.id,
    );
    return;
  }

  db.prepare(`INSERT INTO style_rules (tag_id, body) VALUES (?, ?)`).run(tagId, body);
}

/** The guide sent with a project's batches: the general text plus its tags' rules. */
export function styleGuideFor(db: Db, projectId: number): string {
  const rows = db
    .prepare(
      `SELECT t.name AS tagName, s.body
         FROM style_rules s LEFT JOIN tags t ON t.id = s.tag_id
        WHERE s.tag_id IS NULL
           OR s.tag_id IN (SELECT tag_id FROM project_tags WHERE project_id = ?)
        ORDER BY s.tag_id IS NOT NULL, t.name`,
    )
    .all(projectId) as { tagName: string | null; body: string }[];

  return rows
    .filter((row) => row.body.trim())
    .map((row) => (row.tagName ? `## ${row.tagName}\n\n${row.body.trim()}` : row.body.trim()))
    .join('\n\n');
}

function countLinks(db: Db, table: 'project_tags' | 'trusted_source_tags', tagId: number): number {
  return (
    db.prepare(`SELECT count(*) AS n FROM ${table} WHERE tag_id = ?`).get(tagId) as { n: number }
  ).n;
}

export interface TagUsage {
  id: number;
  name: string;
  /** All glossary rows carrying the tag (Terim Bankası and Sözlük). */
  entries: number;
  /** Terim Bankası rows (`pos IS NULL`). */
  memoryEntries: number;
  /** Sözlük rows (`pos IS NOT NULL`). */
  termEntries: number;
  projects: number;
  sources: number;
}

/**
 * Every tag with what uses it, so the panel can say what a delete or merge touches.
 * The glossary counts come from one pass over the covering index `idx_glossary_list`.
 */
export function listTagUsage(db: Db): TagUsage[] {
  const glossary = new Map(
    (
      db
        .prepare(
          `SELECT tag_id AS id, count(*) AS entries, sum(pos IS NULL) AS memoryEntries
             FROM glossary_entries GROUP BY tag_id`,
        )
        .all() as { id: number; entries: number; memoryEntries: number }[]
    ).map((row) => [row.id, row]),
  );
  return (
    db
      .prepare(
        `SELECT t.id, t.name,
                (SELECT count(*) FROM project_tags p WHERE p.tag_id = t.id) AS projects,
                (SELECT count(*) FROM trusted_source_tags s WHERE s.tag_id = t.id) AS sources
           FROM tags t ORDER BY t.name`,
      )
      .all() as { id: number; name: string; projects: number; sources: number }[]
  ).map((row) => {
    const g = glossary.get(row.id);
    const entries = g?.entries ?? 0;
    const memoryEntries = g?.memoryEntries ?? 0;
    return { ...row, entries, memoryEntries, termEntries: entries - memoryEntries };
  });
}

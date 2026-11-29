import type { Db } from '../db/open.ts';
import { sourceHash } from '../glossary/key.ts';
import type { Catalogue, TranslationUnit } from '../po/types.ts';
import { checkTranslation } from '../quality/check.ts';

export type Family = 'plugin' | 'theme' | 'core' | 'apps' | 'meta' | 'patterns';

export interface ProjectInput {
  family: Family;
  /** e.g. `wp-plugins/woocommerce`. */
  projectPath: string;
  translateUrl: string;
  /** `dev` or `stable`; absent for families with no sub-project, such as themes. */
  subProject?: string;
  /** Plugins and themes only; the other families are not slug-addressable. */
  slug?: string;
  name?: string;
  version?: string;
}

/**
 * Store a project and its catalogue.
 *
 * A unit the export already translated stays translated and settled, with
 * `upstream = 'current'` recording that the work came from the service. A unit
 * that carries a `suggestion` (see `mergeSuggestions`) lands in `review`, never
 * `ok`, with nothing recorded as current upstream.
 */
export function importProject(db: Db, project: ProjectInput, catalogue: Catalogue): number {
  const insertProject = db.prepare(
    `INSERT INTO projects
       (family, project_path, sub_project, translate_url, slug, name, version, po_headers, imported_at)
     VALUES (@family, @projectPath, @subProject, @translateUrl, @slug, @name, @version, @headers,
             datetime('now'))`,
  );

  return db.transaction((): number => {
    const projectId = Number(
      insertProject.run({
        family: project.family,
        projectPath: project.projectPath,
        subProject: project.subProject ?? null,
        translateUrl: project.translateUrl,
        slug: project.slug ?? null,
        name: project.name ?? null,
        version: project.version ?? null,
        headers: JSON.stringify(catalogue.headers),
      }).lastInsertRowid,
    );

    replaceUnits(db, projectId, catalogue);
    return projectId;
  })();
}

/**
 * Write a catalogue's units under a project, replacing whatever is there.
 * Shared by the first import and by a reload.
 */
export function replaceUnits(db: Db, projectId: number, catalogue: Catalogue): void {
  const insertUnit = db.prepare(
    `INSERT INTO translation_units
       (project_id, ordinal, source_hash, msgid, msgid_plural, msgctxt, refs, extracted_comments,
        msgstr, msgstr_plural, state, upstream, blocked, upstream_msgstr, upstream_msgstr_plural,
        suggestion)
     VALUES (@projectId, @ordinal, @hash, @msgid, @msgidPlural, @msgctxt, @refs, @extractedComments,
             @msgstr, @msgstrPlural, @state, @upstream, @blocked, @upstreamMsgstr, @upstreamMsgstrPlural,
             @suggestion)`,
  );

  for (const unit of catalogue.units) {
    const suggestion = unit.msgstr ? (unit.suggestion ?? null) : null;
    // A suggestion is not current upstream: it waits for review there too.
    const translated = Boolean(unit.msgstr) && suggestion === null;
    insertUnit.run({
      projectId,
      ordinal: unit.ordinal,
      hash: sourceHash(unit.msgid, unit.msgidPlural),
      msgid: unit.msgid,
      msgidPlural: unit.msgidPlural ?? null,
      msgctxt: unit.msgctxt ?? null,
      refs: unit.refs ?? null,
      extractedComments: unit.extractedComments ?? null,
      msgstr: unit.msgstr ?? null,
      msgstrPlural: unit.msgstrPlural ?? null,
      state: suggestion ? 'review' : translated ? 'ok' : 'untranslated',
      upstream: translated ? 'current' : 'untranslated',
      // Checked on the way in, so the queue can filter on it in SQL. An
      // upstream translation is not above suspicion.
      // What the service had, kept apart from `msgstr` so the owner's edits never
      // overwrite it. Written here only: import and reload.
      upstreamMsgstr: translated ? unit.msgstr! : null,
      upstreamMsgstrPlural: translated && unit.msgstrPlural ? unit.msgstrPlural : null,
      suggestion,
      blocked: (translated || suggestion !== null) && checkTranslation(unit).length > 0 ? 1 : 0,
    });
  }
}

/** Attach domain tags to a project. Order is not significant — see `applyGlossary`. */
export function setProjectTags(db: Db, projectId: number, tagIds: readonly number[]): void {
  const clear = db.prepare(`DELETE FROM project_tags WHERE project_id = ?`);
  const add = db.prepare(`INSERT INTO project_tags (project_id, tag_id) VALUES (?, ?)`);

  db.transaction(() => {
    clear.run(projectId);
    for (const tagId of tagIds) add.run(projectId, tagId);
  })();
}

/** Identity of an original in GlotPress: context, singular and plural. */
const identity = (unit: { msgctxt?: string | undefined; msgid: string; msgidPlural?: string | undefined }): string =>
  `${unit.msgctxt ?? ''}\u0004${unit.msgid}\u0000${unit.msgidPlural ?? ''}`;

export interface MergedCatalogue {
  catalogue: Catalogue;
  /** Entries of the filtered exports that match no original. */
  ignored: number;
}

/**
 * Fold the waiting and fuzzy exports into the unfiltered one.
 *
 * The unfiltered export lists every original, but an original whose only
 * translation is waiting or fuzzy has an empty msgstr there. Those are filled
 * from the filtered exports and marked with `suggestion`; waiting wins over
 * fuzzy. A unit the unfiltered export already translated is never touched.
 */
export function mergeSuggestions(
  all: Catalogue,
  waiting: Catalogue,
  fuzzy: Catalogue,
): MergedCatalogue {
  const index = new Map<string, TranslationUnit>();
  for (const unit of all.units) index.set(identity(unit), unit);

  let ignored = 0;
  const apply = (source: Catalogue, kind: 'waiting' | 'fuzzy'): void => {
    for (const entry of source.units) {
      const target = index.get(identity(entry));
      if (!target) {
        ignored += 1;
        continue;
      }
      if (!entry.msgstr || target.msgstr || target.suggestion) continue;
      target.msgstr = entry.msgstr;
      if (entry.msgstrPlural) target.msgstrPlural = entry.msgstrPlural;
      target.suggestion = kind;
    }
  };
  apply(waiting, 'waiting');
  apply(fuzzy, 'fuzzy');

  return { catalogue: all, ignored };
}

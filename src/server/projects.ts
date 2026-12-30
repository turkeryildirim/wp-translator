import type { Db } from '../db/open.ts';
import { parsePo } from '../po/parse.ts';
import { importProject, mergeSuggestions, replaceUnits, setProjectTags } from '../project/import.ts';
import type { Catalogue } from '../po/types.ts';
import { logMessage } from '../db/logs.ts';
import { fetchExport } from '../wporg/fetch.ts';
import { fetchMetadata } from '../wporg/metadata.ts';
import { exportUrl, parseProjectUrl } from '../wporg/project.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { saveUnit } from './review.ts';
import { isTranslating } from './translate.ts';

/** Why a project's units cannot be replaced or deleted while a run holds their ids. */
const RUN_ACTIVE =
  'Bu proje için bir çeviri çalışması sürüyor. Önce çalışmayı durdurun, bitmesini bekleyin ya da sonra tekrar deneyin.';

/** Identity of an original in GlotPress: context, singular and plural. */
const originalKey = (unit: { msgctxt?: string | undefined; msgid: string; msgidPlural?: string | undefined }): string =>
  `${unit.msgctxt ?? ''}\u0004${unit.msgid}\u0000${unit.msgidPlural ?? ''}`;

/**
 * The whole catalogue of a project: every original, with waiting and fuzzy
 * submissions folded in. Four exports, fetched one after the other to stay under
 * the service's rate limit. A failing filtered export fails the whole fetch —
 * a silent partial import would hide the owner's pending work.
 *
 * The unfiltered export can carry an old translation for an original GlotPress
 * counts as untranslated (the untranslated export lists it with an empty
 * msgstr). That export is the truth: such a unit arrives untranslated, never as
 * an approved upstream translation.
 */
export async function fetchCatalogue(db: Db, projectPath: string, signal?: AbortSignal): Promise<Catalogue> {
  const options = signal ? { signal } : {};
  const po = await fetchExport(exportUrl(projectPath, { status: 'all' }), options);
  const all = parsePo(po);
  if (all.units.length === 0) return all;

  const filtered = async (status: 'waiting' | 'fuzzy' | 'untranslated', label: string): Promise<Catalogue> => {
    try {
      return parsePo(await fetchExport(exportUrl(projectPath, { status }), options));
    } catch (problem) {
      // A stop is not a failed export.
      signal?.throwIfAborted();
      const reason = problem instanceof Error ? problem.message : String(problem);
      const failure = new Error(`${label} çeviriler alınamadı, içe aktarma yapılmadı (${projectPath}): ${reason}`, { cause: problem });
      // Still a rate limit to the caller, who waits and repeats the import.
      if (problem instanceof Error && problem.name === 'RateLimited') failure.name = problem.name;
      throw failure;
    }
  };
  const waiting = await filtered('waiting', 'Bekleyen');
  const fuzzy = await filtered('fuzzy', 'Fuzzy');
  const untranslated = await filtered('untranslated', 'Çevrilmemiş');

  const open = new Set(
    untranslated.units
      .filter((entry) => !entry.msgstr && !entry.msgstrPlural)
      .map((entry) => originalKey(entry)),
  );
  for (const unit of all.units) {
    if (!open.has(originalKey(unit))) continue;
    delete unit.msgstr;
    delete unit.msgstrPlural;
  }

  const { catalogue, ignored } = mergeSuggestions(all, waiting, fuzzy);
  if (ignored > 0) {
    logMessage(db, {
      level: 'info',
      category: 'import',
      message: `${projectPath}: bekleyen/fuzzy dışa aktarımlarındaki ${ignored} kayıt hiçbir özgün metinle eşleşmedi, yok sayıldı.`,
      details: { projectPath, ignored },
    });
  }
  return catalogue;
}

/**
 * Write everything an add stores — the project, its tags, the metadata and the
 * glossary fill — as one unit, so a failure leaves nothing behind. Synchronous:
 * a transaction cannot span an await, which is why the fetching is done first.
 */
function storeProject(
  db: Db,
  project: Parameters<typeof importProject>[1],
  catalogue: Parameters<typeof importProject>[2],
  metadata: { description?: string | null | undefined; readme?: string | null | undefined },
  tagIds: readonly number[],
  onStored?: (projectId: number) => void,
): { projectId: number } {
  return db.transaction(() => {
    if (tagIds.length > 0) {
      const known = new Set(
        (db.prepare(`SELECT id FROM tags`).all() as { id: number }[]).map((row) => row.id),
      );
      const unknown = tagIds.filter((id) => !known.has(id));
      if (unknown.length > 0) throw badRequest(`Geçersiz etiket numarası: ${unknown.join(', ')}.`);
    }

    const projectId = importProject(db, project, catalogue);
    setProjectTags(db, projectId, tagIds);

    if (metadata.description || metadata.readme) {
      db.prepare(`UPDATE projects SET description = ?, readme = ? WHERE id = ?`).run(
        metadata.description ?? null,
        metadata.readme ?? null,
        projectId,
      );
    }

    onStored?.(projectId);
    return { projectId };
  })();
}

export interface AddProjectResult {
  projectId: number;
  strings: number;
  /** Units that arrived as a waiting or fuzzy submission, now in review. */
  suggestions: { waiting: number; fuzzy: number };
  /** Tags wordpress.org lists for the project, as suggestions for the owner. */
  suggestedTags: string[];
}

/**
 * Add a project to translate, using the sub-project the owner pasted. Metadata
 * comes from wordpress.org where the family has it, and is absent otherwise.
 */
export async function addProject(
  db: Db,
  url: string,
  tagIds: readonly number[],
  onStored?: (projectId: number) => void,
  /** An abort stores nothing. */
  signal?: AbortSignal,
): Promise<AddProjectResult> {
  const ref = parseProjectUrl(url);

  const already = db
    .prepare(
      `SELECT id, name, project_path, sub_project, translate_url
         FROM projects
        WHERE translate_url = ?
           OR (project_path = ? AND ifnull(sub_project, '') = ifnull(?, ''))`,
    )
    .get(url, ref.projectPath, ref.subProject ?? '') as
    | {
        id: number;
        name: string | null;
        project_path: string;
        sub_project: string | null;
        translate_url: string;
      }
    | undefined;

  if (already) {
    const displayName = already.name ?? already.project_path;
    const sub = already.sub_project ? ` (${already.sub_project})` : '';
    throw new Error(
      `Bu proje zaten eklenmiş: "${displayName}${sub}". Kataloğu güncellemek için Çeviri ekranından bu projeyi seçip "Yenile" butonunu kullanabilirsiniz.`,
    );
  }

  // GlotPress puts status in an export filter rather than in the PO, so the
  // catalogue is the unfiltered export plus the waiting, fuzzy and untranslated ones.
  const [catalogue, metadata] = await Promise.all([
    fetchCatalogue(db, ref.projectPath, signal),
    fetchMetadata(ref.family, ref.slug),
  ]);
  signal?.throwIfAborted();

  if (catalogue.units.length === 0) {
    throw new Error(`${ref.projectPath} returned an empty catalogue. Check the URL.`);
  }

  const { projectId } = storeProject(
    db,
    {
      family: ref.family,
      projectPath: ref.projectPath,
      translateUrl: url,
      ...(ref.subProject ? { subProject: ref.subProject } : {}),
      ...(ref.slug ? { slug: ref.slug } : {}),
      ...(metadata.name ? { name: metadata.name } : {}),
      ...(metadata.version ? { version: metadata.version } : {}),
    },
    catalogue,
    metadata,
    tagIds,
    onStored,
  );

  return {
    projectId,
    strings: catalogue.units.length,
    suggestions: {
      waiting: catalogue.units.filter((unit) => unit.suggestion === 'waiting').length,
      fuzzy: catalogue.units.filter((unit) => unit.suggestion === 'fuzzy').length,
    },
    suggestedTags: metadata.tags ?? [],
  };
}

export function removeProject(db: Db, projectId: number): void {
  if (isTranslating(projectId)) throw conflict(RUN_ACTIVE);
  db.prepare(`DELETE FROM projects WHERE id = ?`).run(projectId);
}

export interface ImportSourcesResult {
  added: Array<{ id: number; name: string; strings: number }>;
  skipped: Array<{ id: number; name: string; reason: string }>;
  errors: Array<{ id: number; name: string; error: string }>;
}

/**
 * Import one or more trusted sources as active translation projects.
 * Preserves the project's tags and uses its custom label when metadata has no name.
 */
export async function importSourcesToProjects(
  db: Db,
  sourceIds: readonly number[],
): Promise<ImportSourcesResult> {
  const result: ImportSourcesResult = {
    added: [],
    skipped: [],
    errors: [],
  };

  for (const sourceId of sourceIds) {
    const source = db
      .prepare(
        `SELECT id, translate_url AS translateUrl, project_path AS projectPath,
                family, label
           FROM trusted_sources
          WHERE id = ?`,
      )
      .get(sourceId) as
      | {
          id: number;
          translateUrl: string;
          projectPath: string;
          family: import('../wporg/project.ts').Family;
          label: string | null;
        }
      | undefined;

    if (!source) continue;

    const displayName = source.label ?? source.projectPath;

    try {
      const ref = parseProjectUrl(source.translateUrl);

      const already = db
        .prepare(
          `SELECT id, name, project_path, sub_project, translate_url
             FROM projects
            WHERE translate_url = ?
               OR (project_path = ? AND ifnull(sub_project, '') = ifnull(?, ''))`,
        )
        .get(source.translateUrl, ref.projectPath, ref.subProject ?? '') as
        | { id: number; name: string | null }
        | undefined;

      if (already) {
        result.skipped.push({
          id: already.id,
          name: already.name ?? displayName,
          reason: 'Bu proje zaten çeviri projelerinde ekli.',
        });
        continue;
      }

      const [catalogue, metadata] = await Promise.all([
        fetchCatalogue(db, ref.projectPath),
        fetchMetadata(ref.family, ref.slug),
      ]);

      if (catalogue.units.length === 0) {
        result.errors.push({
          id: source.id,
          name: displayName,
          error: `${ref.projectPath} boş bir katalog döndürdü.`,
        });
        continue;
      }

      const projectName = source.label ?? metadata.name ?? undefined;

      const tagRows = db
        .prepare(`SELECT tag_id AS tagId FROM trusted_source_tags WHERE trusted_source_id = ?`)
        .all(source.id) as { tagId: number }[];
      const tagIds = tagRows.map((r) => r.tagId);

      const { projectId } = storeProject(
        db,
        {
          family: ref.family,
          projectPath: ref.projectPath,
          translateUrl: source.translateUrl,
          ...(ref.subProject ? { subProject: ref.subProject } : {}),
          ...(ref.slug ? { slug: ref.slug } : {}),
          ...(projectName ? { name: projectName } : {}),
          ...(metadata.version ? { version: metadata.version } : {}),
        },
        catalogue,
        metadata,
        tagIds,
      );

      result.added.push({
        id: projectId,
        name: projectName ?? displayName,
        strings: catalogue.units.length,
      });
    } catch (err: unknown) {
      result.errors.push({
        id: source.id,
        name: displayName,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return result;
}

export interface ReloadResult {
  strings: number;
  /** Units carrying work that was not the service's, which this discarded. */
  discarded: number;
}

/**
 * Fetch the project again and replace its catalogue.
 *
 * **Discards** the units and everything on them — the model's output, the
 * owner's edits and approvals, the check exceptions. No merge is attempted,
 * because a source string can change under a `msgctxt` that did not. The
 * project row survives, so its tags and its id stay put.
 */
export async function reloadProject(db: Db, projectId: number): Promise<ReloadResult> {
  const project = db
    .prepare(`SELECT project_path AS projectPath FROM projects WHERE id = ?`)
    .get(projectId) as { projectPath: string } | undefined;
  if (!project) throw notFound(`No project with id ${projectId}.`);
  if (isTranslating(projectId)) throw conflict(RUN_ACTIVE);

  const catalogue = await fetchCatalogue(db, project.projectPath);
  if (catalogue.units.length === 0) {
    // An empty catalogue is what a moved or renamed project looks like.
    throw new Error(`${project.projectPath} returned an empty catalogue; nothing was changed.`);
  }

  // Checked again after the fetch: a run may have started while it was out, and
  // from here to the end of the transaction nothing yields.
  if (isTranslating(projectId)) throw conflict(RUN_ACTIVE);

  const discarded = ownWork(db, projectId);

  db.transaction(() => {
    // Reload turns a temporary completion project into a new catalogue. The
    // in-flight completion run must no longer act on or clean up that project.
    db.prepare(`DELETE FROM completion_project_owners WHERE project_id = ?`).run(projectId);
    db.prepare(`DELETE FROM translation_units WHERE project_id = ?`).run(projectId);
    replaceUnits(db, projectId, catalogue);
    db.prepare(`UPDATE projects SET po_headers = ?, imported_at = datetime('now') WHERE id = ?`).run(
      JSON.stringify(catalogue.headers),
      projectId,
    );
  })();

  return { strings: catalogue.units.length, discarded };
}

/** Units the owner or the model touched, as opposed to what arrived translated. */
export function ownWork(db: Db, projectId: number): number {
  return (
    db
      .prepare(
        `SELECT count(*) AS n FROM translation_units
          WHERE project_id = ?
            AND (provenance IS NOT NULL
                 OR (state = 'review' AND suggestion IS NULL)
                 OR (state = 'ok' AND upstream = 'untranslated'))`,
      )
      .get(projectId) as { n: number }
  ).n;
}

export interface BulkResult {
  approved: number;
  /** Units the quality checks refused, which are never approved in bulk. */
  refused: number;
}

/**
 * Approve many units at once. Units that fail a quality check are excluded
 * rather than silently included, and the caller is told how many.
 */
export function bulkApprove(db: Db, unitIds: readonly number[]): BulkResult {
  const result: BulkResult = { approved: 0, refused: 0 };
  if (unitIds.length === 0) return result;

  return db.transaction((): BulkResult => {
    for (const id of unitIds) {
      // Counted from what the unit ended up as, not from what was asked: an empty
      // translation goes back to untranslated rather than being approved.
      const saved = saveUnit(db, id, {}, true);
      if (saved.blocked || saved.unit.state !== 'ok') result.refused += 1;
      else result.approved += 1;
    }
    return result;
  })();
}

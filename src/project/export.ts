import type { Db } from '../db/open.ts';
import { serializePo } from '../po/serialize.ts';
import type { Catalogue, TranslationUnit } from '../po/types.ts';

export interface ExportSummary {
  exported: number;
  /** Units not yet settled — `untranslated` or awaiting review. */
  withheld: number;
}

export interface ExportResult extends ExportSummary {
  po: Buffer;
}

interface UnitRow {
  ordinal: number;
  msgid: string;
  msgid_plural: string | null;
  msgctxt: string | null;
  refs: string | null;
  extracted_comments: string | null;
  msgstr: string | null;
  msgstr_plural: string | null;
}

export interface ExportOptions {
  unitIds?: readonly number[] | undefined;
}

/**
 * Export a project as PO for import into GlotPress.
 *
 * Only approved (`ok`), unblocked units are ever written. When `unitIds` is
 * passed the export is narrowed to those units, but the same rule applies: a
 * selected row that is not approved is withheld, never published.
 */
export function exportProject(db: Db, projectId: number, options?: ExportOptions): ExportResult {
  const project = db
    .prepare(`SELECT po_headers AS headers FROM projects WHERE id = ?`)
    .get(projectId) as { headers: string | null } | undefined;

  if (!project) throw new Error(`No project with id ${projectId}.`);

  let rows: UnitRow[];
  let withheld = 0;

  if (options?.unitIds) {
    if (options.unitIds.length === 0) {
      const headers = project.headers ? (JSON.parse(project.headers) as Record<string, string>) : {};
      return { po: serializePo({ headers, units: [] }), exported: 0, withheld: 0 };
    }
    const placeholders = options.unitIds.map(() => '?').join(', ');
    rows = db
      .prepare(
        `SELECT ordinal, msgid, msgid_plural, msgctxt, refs, extracted_comments,
                msgstr, msgstr_plural
           FROM translation_units
          WHERE project_id = ?
            AND id IN (${placeholders})
            AND msgstr IS NOT NULL AND msgstr <> ''
            AND (msgid_plural IS NULL OR (msgstr_plural IS NOT NULL AND msgstr_plural <> ''))
            AND blocked = 0
            AND state = 'ok'
          ORDER BY ordinal`,
      )
      .all(projectId, ...options.unitIds) as UnitRow[];

    withheld = options.unitIds.length - rows.length;
  } else {
    rows = db
      .prepare(
        `SELECT ordinal, msgid, msgid_plural, msgctxt, refs, extracted_comments,
                msgstr, msgstr_plural
           FROM translation_units
          WHERE project_id = ?
            AND state = 'ok'
            AND blocked = 0
            AND msgstr IS NOT NULL AND msgstr <> ''
            AND (msgid_plural IS NULL OR (msgstr_plural IS NOT NULL AND msgstr_plural <> ''))
          ORDER BY ordinal`,
      )
      .all(projectId) as UnitRow[];

    withheld = (
      db
        .prepare(
          `SELECT count(*) AS n FROM translation_units
            WHERE project_id = ? AND NOT (
              state = 'ok'
              AND blocked = 0
              AND msgstr IS NOT NULL AND msgstr <> ''
              AND (msgid_plural IS NULL OR (msgstr_plural IS NOT NULL AND msgstr_plural <> ''))
            )`,
        )
        .get(projectId) as { n: number }
    ).n;
  }

  const catalogue: Catalogue = {
    headers: project.headers ? (JSON.parse(project.headers) as Record<string, string>) : {},
    units: rows.map(toUnit),
  };

  return { po: serializePo(catalogue), exported: rows.length, withheld };
}

function toUnit(row: UnitRow): TranslationUnit {
  const unit: TranslationUnit = { ordinal: row.ordinal, msgid: row.msgid };

  if (row.msgid_plural) unit.msgidPlural = row.msgid_plural;
  if (row.msgctxt !== null) unit.msgctxt = row.msgctxt;
  if (row.refs) unit.refs = row.refs;
  if (row.extracted_comments) unit.extractedComments = row.extracted_comments;
  if (row.msgstr) unit.msgstr = row.msgstr;
  if (row.msgstr_plural) unit.msgstrPlural = row.msgstr_plural;

  return unit;
}

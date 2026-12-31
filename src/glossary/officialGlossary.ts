import type { Db } from '../db/open.ts';
import { sourceHash } from './key.ts';
import { OWN_ROW_SQL } from './match.ts';

/** `https://translate.wordpress.org/locale/tr/default/glossary/-export/` */
export const OFFICIAL_GLOSSARY_CSV =
  'https://translate.wordpress.org/locale/tr/default/glossary/-export/';

export interface GlossaryTerm {
  en: string;
  tr: string;
  /** noun, verb, adjective, expression, … — a real distinction, see below. */
  pos: string;
  description: string;
}

export interface ImportResult {
  /** Readings the glossary gained since the last import. */
  added: number;
  /** Readings that were already present. */
  kept: number;
  /** Readings dropped upstream and therefore dropped here. */
  removed: number;
  /** Rows with an empty English or Turkish side. */
  skipped: number;
}

/**
 * Import the official WordPress Turkish glossary, the term list the Turkish
 * team maintains by hand. Nothing in the app calls this any more: Sözlük stands
 * on its own since migration 30 (owner decision).
 *
 * Terms are stored under `origin = 'owner'` so a trusted-source sweep never
 * removes them. Both `pos` and the translation are part of the key, because the
 * glossary distinguishes by part of speech and also offers alternatives under
 * one part of speech; keying on the term alone would make the import overwrite
 * itself. It **replaces** the official term rows under `tagId`, so that tag
 * should be dedicated to this import. A row the owner already holds (same
 * source, part of speech and translation, not purely official) is never changed
 * beyond its `is_official` flag, and is never removed.
 */
export function importOfficialGlossary(
  db: Db,
  terms: readonly GlossaryTerm[],
  tagId: number,
): ImportResult {
  const insert = db.prepare(
    `INSERT INTO glossary_entries
       (source_hash, source_text, msgctxt, pos, note, tag_id, translation, origin, is_official, provenance)
     VALUES (@hash, @en, NULL, @pos, @note, @tagId, @tr, 'owner', 1, 'wporg')
     ON CONFLICT (source_hash, pos, translation) WHERE pos IS NOT NULL DO UPDATE SET
       -- The owner's own row only learns that the list carries it too.
       note = CASE WHEN ${OWN_ROW_SQL} THEN note ELSE excluded.note END,
       tag_id = CASE WHEN ${OWN_ROW_SQL} THEN tag_id ELSE excluded.tag_id END,
       provenance = CASE WHEN ${OWN_ROW_SQL}
         THEN ifnull(provenance, CASE WHEN is_official = 1 THEN 'wporg' ELSE 'manual' END)
         ELSE 'wporg' END,
       updated_at = CASE WHEN ${OWN_ROW_SQL} THEN updated_at ELSE datetime('now') END,
       is_official = 1
     RETURNING id`,
  );

  return db.transaction((): ImportResult => {
    // An insert takes an id above every existing one; an upsert keeps its row's.
    const { last } = db.prepare(`SELECT ifnull(max(id), 0) AS last FROM glossary_entries`).get() as {
      last: number;
    };
    // Identity rather than a timestamp: `datetime('now')` has second
    // granularity, so two imports in the same second are indistinguishable and
    // the sweep silently does nothing.
    db.exec(`CREATE TEMP TABLE IF NOT EXISTS seen_terms (id INTEGER PRIMARY KEY)`);
    db.exec(`DELETE FROM seen_terms`);
    const remember = db.prepare(`INSERT OR IGNORE INTO seen_terms (id) VALUES (?)`);

    let skipped = 0;
    for (const term of terms) {
      const en = term.en.trim();
      const tr = term.tr.trim();
      if (!en || !tr) {
        skipped += 1;
        continue;
      }

      const row = insert.get({
        hash: sourceHash(en),
        en,
        pos: term.pos.trim() || null,
        note: term.description.trim() || null,
        tagId,
        tr,
      }) as { id: number } | undefined;
      if (row) remember.run(row.id);
    }

    const removed = db
      .prepare(
        `DELETE FROM glossary_entries
          WHERE tag_id = ? AND pos IS NOT NULL AND is_official = 1 AND NOT ${OWN_ROW_SQL}
            AND id NOT IN (SELECT id FROM seen_terms)`,
      )
      .run(tagId).changes;
    // The owner's rows stay wherever they are; they only stop being official.
    db.prepare(
      `UPDATE glossary_entries SET is_official = 0
        WHERE pos IS NOT NULL AND is_official = 1 AND ${OWN_ROW_SQL}
          AND id NOT IN (SELECT id FROM seen_terms)`,
    ).run();

    const { seen, added } = db
      .prepare(`SELECT count(*) AS seen, count(*) FILTER (WHERE id > ?) AS added FROM seen_terms`)
      .get(last) as { seen: number; added: number };
    return { added, kept: seen - added, removed, skipped };
  })();
}

/**
 * Parse the CSV GlotPress serves at `-export/`.
 *
 * Hand-written rather than pulled in as a dependency: the format is four
 * columns, and descriptions contain embedded newlines inside quotes, which is
 * the only part that needs care.
 */
export function parseGlossaryCsv(csv: string): GlossaryTerm[] {
  const rows = parseRows(csv);
  const header = rows.shift();
  if (!header || header[0] !== 'en' || header[1] !== 'tr') {
    throw new Error(`Unexpected glossary CSV header: ${header?.join(', ') ?? '(empty)'}`);
  }

  return rows
    .filter((row) => row.length >= 2 && row[0])
    .map((row) => ({
      en: row[0] ?? '',
      tr: row[1] ?? '',
      pos: row[2] ?? '',
      description: row[3] ?? '',
    }));
}

function parseRows(csv: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let i = 0; i < csv.length; i += 1) {
    const char = csv[i];

    if (quoted) {
      if (char !== '"') field += char;
      else if (csv[i + 1] === '"') { field += '"'; i += 1; }
      else quoted = false;
      continue;
    }

    if (char === '"') quoted = true;
    else if (char === ',') { row.push(field); field = ''; }
    else if (char === '\n') { row.push(field); rows.push(row); row = []; field = ''; }
    else if (char !== '\r') field += char;
  }

  if (field || row.length > 0) { row.push(field); rows.push(row); }
  return rows;
}

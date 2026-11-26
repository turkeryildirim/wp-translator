import { beforeEach, describe, expect, it } from 'vitest';
import { openDb, type Db } from '../src/db/open.ts';
import { syncTrustedSource } from '../src/glossary/sync.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';

const catalogue = (units: Partial<TranslationUnit>[]): Catalogue => ({
  headers: {},
  units: units.map((u, ordinal) => ({ ordinal, msgid: '', ...u }) as TranslationUnit),
});

let db: Db;
let sourceId: number;
let tagId: number;

const count = (table: string): number =>
  (db.prepare(`SELECT count(*) AS n FROM ${table}`).get() as { n: number }).n;

beforeEach(() => {
  db = openDb(':memory:');
  tagId = Number(db.prepare(`INSERT INTO tags (name) VALUES ('general')`).run().lastInsertRowid);
  sourceId = Number(
    db
      .prepare(
        `INSERT INTO trusted_sources (translate_url, family, project_path, label, rank)
         VALUES ('u', 'plugin', 'p', 'p', 1)`,
      )
      .run().lastInsertRowid,
  );
  syncTrustedSource(
    db,
    sourceId,
    catalogue([
      { msgid: 'Save', msgstr: 'Kaydet' },
      { msgid: 'Cancel', msgstr: 'İptal' },
    ]),
    [tagId],
  );
});

describe('syncing a catalogue that parsed to nothing', () => {
  // A failed or truncated download parses to zero units, and zero units looks like
  // "this source dropped everything": both sweeps would then delete every link and
  // every trusted-only entry of the source. A wiped glossary is the invariant.
  it('throws and leaves entries, links and the run history untouched', () => {
    const before = {
      entries: count('glossary_entries'),
      links: count('glossary_entry_sources'),
      runs: count('sync_runs'),
    };
    expect(before.entries).toBe(2);

    expect(() => syncTrustedSource(db, sourceId, catalogue([]), [tagId])).toThrow(/boş|ayrıştırılamadı/i);

    expect(count('glossary_entries')).toBe(before.entries);
    expect(count('glossary_entry_sources')).toBe(before.links);
    expect(count('sync_runs')).toBe(before.runs);
  });
});

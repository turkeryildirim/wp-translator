import Database from 'better-sqlite3';
import { fold, foldTr } from './fold.ts';
import { latestVersion, migrations } from './migrations.ts';
import { bareTranslation, sourceHash, sourceSkeletonHash, sourceVariantHash } from '../glossary/key.ts';
import { variantKeyOf } from '../ai/translationMemory.ts';
import { affixes } from '../text/whitespace.ts';
import { termSource, termTranslation } from '../glossary/termCase.ts';

export type Db = Database.Database;

/**
 * Open the database, creating it on first use and bringing it up to date.
 *
 * `better-sqlite3` is synchronous, which suits a single-user local tool: there
 * is no connection pool and no reason to wrap a local file in async plumbing.
 */
export function openDb(path: string): Db {
  const db = new Database(path);

  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // Searching folds in the application, because SQLite's own folding stops at
  // ASCII. Both search paths already scan, so a callback per row costs the
  // same order as the `LIKE` it replaces.
  db.function('fold', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? fold(value) : value === null ? null : String(value),
  );
  db.function('fold_tr', { deterministic: true }, (value: unknown) =>
    typeof value === 'string' ? foldTr(value) : value === null ? null : String(value),
  );
  db.function('source_variant_hash', { deterministic: true }, (source: unknown, plural: unknown) => {
    if (typeof source !== 'string' || (plural !== null && typeof plural !== 'string')) return null;
    return sourceVariantHash(source, plural);
  });
  db.function('source_skeleton_hash', { deterministic: true }, (source: unknown, plural: unknown) => {
    if (typeof source !== 'string' || (plural !== null && typeof plural !== 'string')) return null;
    return sourceSkeletonHash(source, plural);
  });

  // For migrations 31 and 32: the form Sözlük rows are stored in. A Sözlük that was
  // put in lowercase before 31 came says so, and keeps the names it has in capitals.
  let lowered = false;
  db.function('term_source', { deterministic: true }, (source: unknown) =>
    typeof source === 'string' ? termSource(source) : null,
  );
  db.function('term_translation', { deterministic: true }, (source: unknown, translation: unknown) =>
    typeof source === 'string' && typeof translation === 'string'
      ? lowered
        ? bareTranslation(affixes(source).core, affixes(translation).core)
        : termTranslation(source, translation)
      : null,
  );
  db.function('bare_translation', { deterministic: true }, (source: unknown, translation: unknown) =>
    typeof source === 'string' && typeof translation === 'string'
      ? bareTranslation(affixes(source).core, affixes(translation).core)
      : null,
  );
  // For migration 32: the key AI memory stores a question's edge variants under.
  db.function('memory_variant_key', { deterministic: true }, (source: unknown, question: unknown) => {
    const { context, note } = JSON.parse(String(question)) as { context?: string; note?: string };
    return variantKeyOf({ i: 0, s: String(source), ...(context ? { c: context } : {}), ...(note ? { n: note } : {}) });
  });
  db.function('source_hash_of', { deterministic: true }, (source: unknown, plural: unknown) =>
    typeof source === 'string' ? sourceHash(source, typeof plural === 'string' ? plural : undefined) : null,
  );

  const current = db.pragma('user_version', { simple: true }) as number;

  if (current > latestVersion) {
    throw new Error(
      `Database schema is version ${current}, newer than this build understands (${latestVersion}). ` +
        'Update wp-translator rather than opening it with this one.',
    );
  }

  lowered =
    current === 30 && db.prepare(`SELECT 1 FROM app_settings WHERE key = 'sozluk_lowercase'`).get() !== undefined;

  for (const migration of migrations) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.pragma(`user_version = ${migration.version}`);
    })();
  }

  return db;
}

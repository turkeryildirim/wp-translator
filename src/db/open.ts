import Database from 'better-sqlite3';
import { fold, foldTr } from './fold.ts';
import { latestVersion, migrations } from './migrations.ts';
import { sourceSkeletonHash, sourceVariantHash } from '../glossary/key.ts';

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

  const current = db.pragma('user_version', { simple: true }) as number;

  if (current > latestVersion) {
    throw new Error(
      `Database schema is version ${current}, newer than this build understands (${latestVersion}). ` +
        'Update wp-translator rather than opening it with this one.',
    );
  }

  for (const migration of migrations) {
    if (migration.version <= current) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      db.pragma(`user_version = ${migration.version}`);
    })();
  }

  return db;
}

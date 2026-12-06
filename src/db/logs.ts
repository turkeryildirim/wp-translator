import type { Db } from './open.ts';

export type LogLevel = 'error' | 'warn' | 'info';

export interface SystemLogEntry {
  id: number;
  level: LogLevel;
  category: string;
  message: string;
  details: string | null;
  createdAt: string;
}

/** Every category some code writes with `logMessage`; the screen's filter lists these. */
export const LOG_CATEGORIES: ReadonlyArray<{ id: string; label: string }> = [
  { id: 'translate', label: 'Çeviri' },
  { id: 'propose', label: 'Öneri' },
  { id: 'judge', label: 'Değerlendirme' },
  { id: 'queue_worker', label: 'Kuyruk Denetimi' },
  { id: 'completion', label: 'Proje Tamamlayıcı' },
  { id: 'polyglots', label: 'Polyglots İstekleri' },
  { id: 'sync', label: 'Senkronizasyon' },
  { id: 'glossary', label: 'Sözlük & Terim Bankası' },
  { id: 'import', label: 'Proje İçe Aktarma' },
  { id: 'multi_replace', label: 'Toplu Bul & Değiştir' },
  { id: 'quality', label: 'Kalite Kontrolleri' },
  { id: 'glotpress', label: 'GlotPress & Web' },
  { id: 'engine', label: 'AI Motoru' },
  { id: 'system', label: 'Sistem' },
];

export interface LogFilter {
  level?: LogLevel | undefined;
  category?: string | undefined;
  search?: string | undefined;
  /** Inclusive day, `YYYY-MM-DD` (UTC, as stored). Anything else is ignored. */
  dateFrom?: string | undefined;
  /** Inclusive day, `YYYY-MM-DD`. */
  dateTo?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

/**
 * Inserts a system log and automatically cleans up logs older than 90 days.
 */
export function logMessage(
  db: Db,
  entry: {
    level: LogLevel;
    category: string;
    message: string;
    details?: unknown;
  },
): void {
  try {
    const detailsStr = entry.details
      ? typeof entry.details === 'string'
        ? entry.details
        : JSON.stringify(entry.details, null, 2)
      : null;

    db.prepare(`
      INSERT INTO system_logs (level, category, message, details)
      VALUES (?, ?, ?, ?)
    `).run(entry.level, entry.category, entry.message, detailsStr);

    // Enforce the 90-day retention policy (owner decision)
    db.prepare(`
      DELETE FROM system_logs
       WHERE created_at < datetime('now', '-90 days')
    `).run();
  } catch (err) {
    console.error('Failed to write system log:', err);
  }
}

/**
 * Retrieves paginated system logs matching the filter.
 */
export function listSystemLogs(
  db: Db,
  filter?: LogFilter,
): { total: number; entries: SystemLogEntry[] } {
  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (filter?.level) {
    whereClauses.push('level = ?');
    params.push(filter.level);
  }

  if (filter?.category) {
    whereClauses.push('category = ?');
    params.push(filter.category);
  }

  const day = /^\d{4}-\d{2}-\d{2}$/;
  if (filter?.dateFrom && day.test(filter.dateFrom)) {
    whereClauses.push('created_at >= ?');
    params.push(`${filter.dateFrom} 00:00:00`);
  }
  if (filter?.dateTo && day.test(filter.dateTo)) {
    // Through the end of that day: strictly before the next one.
    whereClauses.push("created_at < datetime(?, '+1 day')");
    params.push(`${filter.dateTo} 00:00:00`);
  }

  if (filter?.search?.trim()) {
    // Folded in the application; SQLite's LIKE folds ASCII only.
    whereClauses.push('(instr(fold(message), fold(?)) > 0 OR instr(fold(details), fold(?)) > 0)');
    params.push(filter.search.trim(), filter.search.trim());
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

  const totalRow = db.prepare(`SELECT count(*) AS cnt FROM system_logs ${whereSql}`).get(...params) as { cnt: number };
  const total = totalRow?.cnt ?? 0;

  const limit = filter?.limit ?? 100;
  const offset = filter?.offset ?? 0;

  const entries = db.prepare(`
    SELECT id, level, category, message, details, created_at AS createdAt
      FROM system_logs
     ${whereSql}
     ORDER BY id DESC
     LIMIT ? OFFSET ?
  `).all(...params, limit, offset) as SystemLogEntry[];

  return { total, entries };
}

/**
 * Clears all system logs.
 */
export function clearSystemLogs(db: Db): number {
  const info = db.prepare('DELETE FROM system_logs').run();
  return info.changes;
}

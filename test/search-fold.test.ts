import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { listSystemLogs, logMessage } from '../src/db/logs.ts';
import { listMemoryEntries, remember } from '../src/ai/memory.ts';

describe('Turkish case-insensitive search', () => {
  it('finds a log whatever the case of the dotted and dotless i', () => {
    const db = openDb(':memory:');
    logMessage(db, { level: 'info', category: 'c', message: 'İstanbul sunucusu' });
    logMessage(db, { level: 'info', category: 'c', message: 'ılık', details: 'IŞIK' });
    logMessage(db, { level: 'info', category: 'c', message: 'başka' });

    // LIKE folds ASCII only, so neither of these matches with it.
    expect(listSystemLogs(db, { search: 'istanbul' }).total).toBe(1);
    expect(listSystemLogs(db, { search: 'ISTANBUL' }).total).toBe(1);
    expect(listSystemLogs(db, { search: 'ışık' }).entries.map((e) => e.message)).toEqual(['ılık']);
    // Wildcards are text, not patterns.
    expect(listSystemLogs(db, { search: '%' }).total).toBe(0);
  });

  it('finds a memory entry the same way', () => {
    const db = openDb(':memory:');
    remember(db, { kind: 'translation', keyHash: 'k1', rulesHash: 'r', sourceText: 'İstanbul', question: {}, answer: { t: 'x' } });
    remember(db, { kind: 'translation', keyHash: 'k2', rulesHash: 'r', sourceText: 'Ankara', question: {}, answer: { t: 'ISPARTA' } });

    expect(listMemoryEntries(db, { search: 'istanbul' }).total).toBe(1);
    expect(listMemoryEntries(db, { search: 'ısparta' }).entries.map((e) => e.keyHash)).toEqual(['k2']);
    expect(listMemoryEntries(db, { search: '%' }).total).toBe(0);
  });
});

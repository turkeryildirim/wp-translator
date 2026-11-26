import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { importProject } from '../src/project/import.ts';
import {
  startTranslation,
  stopTranslation,
  translateProgress,
  whenTranslationSettled,
} from '../src/server/translate.ts';
import type { TranslationUnit } from '../src/po/types.ts';
import type { TranslationProvider } from '../src/translate/types.ts';

const root = fileURLToPath(new URL('..', import.meta.url));

describe('what the Electron quit does before the backup', () => {
  // electron/main.ts imports `electron` and cannot run under Vitest; its order
  // of operations is pinned from the source instead.
  const main = readFileSync(`${root}electron/main.ts`, 'utf-8');
  const handler = main.slice(main.indexOf("app.on('before-quit'"), main.indexOf("app.on('will-quit'"));
  const at = (needle: string): number => handler.indexOf(needle);

  it('stops translation, the queue worker and the sync, then waits, then backs up', () => {
    for (const needle of ['stopTranslation()', 'queueWorkerManager.stop()', 'stopSync()', 'settleWithin(', 'createDatabaseBackup(']) {
      expect(at(needle), needle).toBeGreaterThan(-1);
    }
    expect(at('stopSync()')).toBeLessThan(at('settleWithin('));
    expect(at('settleWithin(')).toBeLessThan(at('createDatabaseBackup('));
  });

  it('waits for the queue worker and the translation run, with a short bound', () => {
    expect(handler).toContain('queueWorkerManager.whenIdle()');
    expect(handler).toContain('whenTranslationSettled()');
    const bound = /QUIT_SETTLE_MS = (\d+)/.exec(main);
    expect(Number(bound?.[1])).toBeGreaterThan(0);
    expect(Number(bound?.[1])).toBeLessThanOrEqual(5000);
  });
});

describe('whenTranslationSettled', () => {
  it('resolves only after a stopped run has fully unwound', async () => {
    const db = openDb(':memory:');
    const projectId = importProject(
      db,
      { family: 'plugin', projectPath: 'p', translateUrl: 't' },
      { headers: {}, units: [{ ordinal: 0, msgid: 'Save' }] as TranslationUnit[] },
    );
    let release: () => void = () => {};
    const provider: TranslationProvider = {
      name: 'slow',
      translate: () =>
        new Promise((resolve) => {
          release = () => resolve([]);
        }),
    };
    startTranslation(db, projectId, { provider, lanes: 1, staggerMs: 0 });
    while (translateProgress().inFlight === 0) await new Promise((r) => setTimeout(r, 5));

    stopTranslation();
    let settled = false;
    const waiting = whenTranslationSettled().then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false);
    expect(translateProgress().running).toBe(true);

    release();
    await waiting;
    expect(translateProgress().running).toBe(false);
  });
});

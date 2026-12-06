import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

function functionsFrom(component: string, names: string[], context: Record<string, unknown>): Record<string, (...args: never[]) => Promise<void>> {
  const vue = readFileSync(new URL(`../panel/src/${component}.vue`, import.meta.url), 'utf8');
  const script = vue.match(/<script setup lang="ts">([\s\S]*?)<\/script>/)?.[1];
  if (!script) throw new Error(`Missing script in ${component}`);
  const source = ts.createSourceFile(`${component}.ts`, script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declarations = names.map((name) => {
    const declaration = source.statements.find((statement) => ts.isFunctionDeclaration(statement) && statement.name?.text === name);
    if (!declaration) throw new Error(`Missing ${name} in ${component}`);
    return declaration.getText(source);
  });
  const javascript = ts.transpileModule(declarations.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return new Function('context', `with (context) { ${javascript}; return { ${names.join(', ')} }; }`)(context);
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

const ref = <T>(value: T) => ({ value });

function glossary() {
  const first = { id: 1, translation: 'eski' };
  const second = { id: 2, translation: 'başka' };
  const result = deferred<{ entry: typeof first }>();
  const context = {
    rows: ref([first, second]), selected: ref<typeof first | null>(first), saving: ref(false), notice: ref(''),
    draftSource: ref('Source'), draftSourcePlural: ref(''), draft: ref('ilk'), draftPlural: ref(''),
    draftPos: ref('noun'), draftNote: ref(''), updateEntry: vi.fn(() => result.promise), fillDrafts: vi.fn(),
  };
  const { save } = functionsFrom('GlossaryBrowser', ['save'], context);
  return { context, first, second, result, save: save! };
}

describe('glossary save while editing', () => {
  it('keeps the newly selected row and its draft when an older save finishes', async () => {
    const { context, second, result, save } = glossary();
    const pending = save();
    context.selected.value = second;
    context.draft.value = 'yeni taslak';
    result.resolve({ entry: { id: 1, translation: 'ilk' } });
    await pending;
    expect(context.rows.value[0]?.translation).toBe('ilk');
    expect(context.selected.value).toEqual(second);
    expect(context.draft.value).toBe('yeni taslak');
    expect(context.fillDrafts).not.toHaveBeenCalled();
  });

  it('preserves edits made to the saved row and refreshes unchanged drafts', async () => {
    const changed = glossary();
    const pending = changed.save();
    changed.context.draft.value = 'sonraki düzenleme';
    changed.result.resolve({ entry: { id: 1, translation: 'ilk' } });
    await pending;
    expect(changed.context.draft.value).toBe('sonraki düzenleme');
    expect(changed.context.fillDrafts).not.toHaveBeenCalled();
    expect(changed.context.notice.value).toContain('henüz kaydedilmedi');

    const unchanged = glossary();
    const normal = unchanged.save();
    unchanged.result.resolve({ entry: { id: 1, translation: 'ilk' } });
    await normal;
    expect(unchanged.context.fillDrafts).toHaveBeenCalledWith({ id: 1, translation: 'ilk' });
  });
});

describe('Polyglots note while saving', () => {
  it('keeps newer typing and rejects stale fetch results after a save', async () => {
    const read = deferred<{ entries: never[]; lastScanAt: null; note: string }>();
    const saved = deferred<{ note: string }>();
    const context = {
      loading: ref(false), savingNote: ref(false), noteVersion: 0, entries: ref([]), lastScanAt: ref(null),
      noteText: ref('ilk'), savedNote: ref('eski'),
      fetchPolyglotsRequests: () => read.promise, savePolyglotsNote: vi.fn(() => saved.promise),
      get noteDirty() { return { value: this.noteText.value !== this.savedNote.value }; },
    };
    const { syncNoteFromServer, loadFromDb, saveNote } = functionsFrom(
      'PolyglotsRequests', ['syncNoteFromServer', 'loadFromDb', 'saveNote'], context,
    );
    Object.assign(context, { syncNoteFromServer });
    const pendingRead = loadFromDb!();
    const pendingSave = saveNote!();
    context.noteText.value = 'sonraki düzenleme';
    saved.resolve({ note: 'ilk' });
    await pendingSave;
    read.resolve({ entries: [], lastScanAt: null, note: 'eski' });
    await pendingRead;
    expect(context.noteText.value).toBe('sonraki düzenleme');
    expect(context.savedNote.value).toBe('ilk');
    expect(context.savePolyglotsNote).toHaveBeenCalledWith('ilk');
  });

  it('ignores a scan started during an unfinished save', async () => {
    const scan = deferred<{ entries: never[]; lastScanAt: null; note: string }>();
    const saved = deferred<{ note: string }>();
    const context = {
      scanning: ref(false), savingNote: ref(false), noteVersion: 0, entries: ref([]), lastScanAt: ref(null),
      noteText: ref('ilk'), savedNote: ref('eski'),
      scanPolyglotsRequests: () => scan.promise, savePolyglotsNote: () => saved.promise,
      get noteDirty() { return { value: this.noteText.value !== this.savedNote.value }; },
    };
    const { syncNoteFromServer, runScan, saveNote } = functionsFrom(
      'PolyglotsRequests', ['syncNoteFromServer', 'runScan', 'saveNote'], context,
    );
    Object.assign(context, { syncNoteFromServer });
    const pendingSave = saveNote!();
    const pendingScan = runScan!();
    saved.resolve({ note: 'ilk' });
    await pendingSave;
    scan.resolve({ entries: [], lastScanAt: null, note: 'eski' });
    await pendingScan;
    expect(context.noteText.value).toBe('ilk');
    expect(context.savedNote.value).toBe('ilk');
  });
});

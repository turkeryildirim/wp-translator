import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string): string => readFileSync(`${root}${path}`, 'utf-8');
const panel = (name: string): string => read(`panel/src/${name}`);
const script = (name: string): string => panel(name).split('<template>')[0] ?? '';

describe('the panel is type-checked', () => {
  it('has a config that includes .vue files and the DOM lib', () => {
    const config = JSON.parse(read('tsconfig.panel.json')) as {
      extends: string;
      compilerOptions: { lib: string[] };
      include: string[];
    };

    expect(config.extends).toBe('./tsconfig.json');
    expect(config.include).toContain('panel/src/**/*.vue');
    expect(config.include).toContain('panel/src/**/*.ts');
    expect(config.compilerOptions.lib).toEqual(expect.arrayContaining(['DOM', 'DOM.Iterable']));
  });

  it('does not loosen the compiler to get there', () => {
    const config = read('tsconfig.panel.json');

    expect(config).not.toMatch(/"strict"\s*:\s*false|"exactOptionalPropertyTypes"\s*:\s*false/);
    expect(config).not.toContain('noUncheckedIndexedAccess": false');
  });

  it('has a script that runs vue-tsc against it', () => {
    const pkg = JSON.parse(read('package.json')) as { scripts: Record<string, string> };

    expect(pkg.scripts['typecheck:panel']).toBe('vue-tsc --noEmit -p tsconfig.panel.json');
  });

  it('suppresses nothing', () => {
    for (const name of readdirSync(`${root}panel/src`)) {
      if (!/\.(vue|ts)$/.test(name)) continue;
      expect(panel(name), name).not.toMatch(/@ts-ignore|@ts-expect-error|@ts-nocheck/);
    }
  });
});

describe('MultiReplace speaks to the notifier correctly', () => {
  it('passes a kind first in every call', () => {
    // notify(kind, text): the old calls had the text first, so TypeScript saw a
    // sentence where a kind belongs and the toast was styled by the wrong word.
    const source = panel('MultiReplace.vue');
    const calls = [...source.matchAll(/notify\(\s*([^,]+),/g)].map((match) => match[1]!.trim());

    expect(calls.length).toBeGreaterThan(0);
    for (const first of calls) {
      expect(first, `notify(${first}, …)`).toMatch(/^'(ok|error)'$|^res\.blocked > 0 \? 'error' : 'ok'$/);
    }
    expect(source).not.toMatch(/'(warn|success)'\s*\)/);
  });

  it('executes the query that was previewed, not the live form', () => {
    const source = script('MultiReplace.vue');
    const execute = source.slice(source.indexOf('async function handleReplaceSelected'), source.indexOf('function escapeHtml'));

    expect(execute).toContain('frozen.value');
    expect(execute).not.toMatch(/findText\.value|replaceText\.value|caseSensitive\.value|targetScope\.value|projectScope\.value|pickedProjects\.value|sourceText\.value/);
    expect(source).toMatch(/watch\(\s*\[projectScope, pickedProjects, \(\) => props\.projectId, sourceText, findText, replaceText, caseSensitive, targetScope\]/);
  });
});

describe('prompt() is not used', () => {
  it('appears nowhere in the panel, because Electron does not implement it', () => {
    for (const name of readdirSync(`${root}panel/src`)) {
      if (!/\.(vue|ts)$/.test(name)) continue;
      const code = panel(name).replace(/<!--[\s\S]*?-->/g, '').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code, name).not.toMatch(/(^|[^.\w])(window\.)?prompt\(/m);
    }
  });

  it('has an in-page dialog for the override reason', () => {
    const table = panel('ReviewTable.vue');

    expect(table).toMatch(/role="dialog"[\s\S]*aria-modal="true"/);
    expect(table).toContain('Vazgeç');
    expect(table).toContain('@keydown.esc');
  });
});

describe('bulk actions from the review screen', () => {
  it('sends the filter to wp.org publish as a query string, like bulkSetState', () => {
    // An object here arrived as an empty filter and published the whole project.
    const app = script('App.vue');
    const publish = app.slice(app.indexOf('publishToWporg(\n'), app.indexOf("notify('ok', res.message"));

    expect(publish).toContain('new URLSearchParams(');
    expect(publish).toContain('.toString()');
    expect(read('panel/src/api.ts')).toMatch(/publishToWporg[\s\S]*filter\?: string/);
  });

  it('reads one snapshot of the applied filter for every whole-filter action', () => {
    const app = script('App.vue');

    expect(app).not.toMatch(/queryParams\(false\)/);
    // Two whole-filter readers remain: bulk actions and AI translation. In-project
    // find & replace now goes through the pinned MultiReplace component.
    expect(app.match(/queryParams\(applied\.value, false\)/g)?.length).toBeGreaterThanOrEqual(2);
    expect(app).toMatch(/applied\.value = snapshot/);
  });

  it('clears the whole-filter tick when the tab changes', () => {
    const app = script('App.vue');
    const show = app.slice(app.indexOf('function show('), app.indexOf('function show(') + 200);

    expect(show).toContain('clearSelection()');
  });

  it('refuses AI translation of a filter the server scope cannot express', () => {
    const app = script('App.vue');

    expect(app).toContain('translateScopeForFilter');
    expect(app).toMatch(/notify\(\s*'error',\s*'AI çevirisi "filtredeki tümü"/);
  });

  it('reloads the list when the review screen comes back', () => {
    const app = script('App.vue');
    const watcher = app.slice(app.indexOf('watch(screen'), app.indexOf('watch(selected'));

    expect(watcher).toContain('load()');
  });

  it('looks for a run already in progress when it starts', () => {
    expect(script('App.vue')).toMatch(/resumeTranslation\(\)/);
  });

  it('keeps the table mounted while the list loads, so drafts survive', () => {
    const template = panel('App.vue').split('<template>').slice(1).join('<template>');
    const table = template.slice(template.indexOf('<ReviewTable'));

    expect(table).not.toMatch(/<ReviewTable\s+v-else/);
    expect(template).not.toMatch(/<p v-if="loading" class="status">/);
    expect(table).toContain('v-show="units.length > 0"');
  });

  it('asks before switching away from unsaved drafts', () => {
    const app = script('App.vue');

    expect(app).toContain('confirmDiscardDrafts');
    expect(panel('App.vue')).toContain('goScreen(item.screen)');
  });
});

describe('keyboard shortcuts', () => {
  const keys = (): string => {
    const code = script('ReviewTable.vue');
    return code.slice(code.indexOf('const OWN_KEYS'), code.indexOf("onMounted(() => window.addEventListener"));
  };

  it('implements the Shift+R the footer advertises', () => {
    expect(panel('App.vue')).toContain('>Shift+R</kbd> Reddet');
    expect(keys()).toMatch(/case 'R':[\s\S]*shiftKey[\s\S]*reject\(\)/);
  });

  it('leaves selects, buttons, dialogs and editable regions to themselves', () => {
    const code = keys();

    for (const selector of ['select', 'button', '[contenteditable', '[role="dialog"]', '[aria-modal="true"]']) {
      expect(code, selector).toContain(selector);
    }
    expect(code).toMatch(/document\.querySelector\('\[role="dialog"\]\[aria-modal="true"\]/);
  });

  it('does not take Ctrl+R for a reject', () => {
    expect(keys()).toMatch(/event\.ctrlKey \|\| event\.metaKey\) && event\.key !== 'Enter'/);
  });

  it('gives the translate dialog a role and Esc', () => {
    const app = panel('App.vue');

    expect(app).toMatch(/role="dialog"\s+aria-modal="true"\s+aria-labelledby="translate-dialog-title"/);
    expect(script('App.vue')).toMatch(/event\.key !== 'Escape'/);
  });
});

describe('proposals and details belong to their row', () => {
  it('remembers which unit an AI proposal was requested for', () => {
    const code = script('ReviewTable.vue');

    expect(code).toMatch(/storedProposal = ref<\{ unitId: number/);
    expect(code).toMatch(/stored\.unitId !== unit\.id/);
    expect(code).toMatch(/current\.value\?\.id !== unitId/);
  });

  it('drops an inspector reply for a row that is no longer current', () => {
    const code = script('ReviewTable.vue');
    const fetch = code.slice(code.indexOf('async function refreshDetail'), code.indexOf('watch(\n  () => current.value?.id'));

    expect(fetch).toMatch(/current\.value\?\.id === id\) detail\.value = fetched/);
  });

  it('guards the Terim Bankası detail fetch (the Sözlük detail is synchronous: it needs no fetch)', () => {
    expect(script('TranslationMemoryBrowser.vue')).toMatch(/selected\.value\?\.id !== entry\.id\) return/);
  });

  it('sequences the list loads of the memory and log screens', () => {
    for (const name of ['AiMemory.vue', 'SystemLogs.vue']) {
      const code = script(name);
      expect(code, name).toContain('createTicket()');
      expect(code, name).toMatch(/isCurrent\(mine\)\) return/);
    }
  });
});

describe('one source for shared facts', () => {
  it('has no private formatPos left', () => {
    for (const name of ['ReviewTable.vue', 'GlossaryBrowser.vue', 'TranslationMemoryBrowser.vue']) {
      const code = script(name);
      expect(code, name).not.toMatch(/function formatPos/);
      expect(code, name).toContain("from './pos.ts'");
    }
  });

  it('offers every part of speech in the dropdowns by looping the shared table', () => {
    for (const name of ['App.vue', 'ReviewTable.vue', 'GlossaryBrowser.vue', 'TranslationMemoryBrowser.vue']) {
      expect(panel(name), name).toContain('v-for="pos in POS_OPTIONS"');
      expect(panel(name), name).not.toContain('<option value="noun">');
    }
  });

  it('decides blocked in one place', () => {
    expect(script('App.vue')).toContain('isBlocked(previous)');
    expect(panel('ReviewTable.vue')).toContain('isBlocked(unit)');
    expect(panel('ReviewTable.vue')).not.toMatch(/blocked: unit\.failures\.length/);
  });
});

describe('what the owner can clear and confirm', () => {
  it('sends an empty note to the glossary so the server can clear it', () => {
    const code = script('GlossaryBrowser.vue');

    expect(code).not.toMatch(/draftNote\.value\.trim\(\) \|\| undefined/);
    expect(code).toMatch(/draftNote\.value\.trim\(\),/);
  });

  it('asks before every queue run, naming the automatic choices', () => {
    const code = script('QueueReview.vue');
    const start = code.slice(code.indexOf('async function handleStart'), code.indexOf('async function handleStop'));

    expect(start).toMatch(/confirm\(/);
    expect(start).toContain('autoApprove');
    expect(start).toContain('autoReject');
    expect(start).toContain('translate.wordpress.org');
  });

  it('asks before every completer run, naming the automatic send', () => {
    const code = script('CompletionReview.vue');
    const start = code.slice(code.indexOf('async function handleStart'), code.indexOf('async function handleStop'));

    expect(start).toMatch(/confirm\(/);
    expect(start).toContain('translate.wordpress.org');
    expect(start).toContain('onayınız beklenmeden');
    expect(code).toContain('clearedThrough');
  });

  it('shows every active completer sub-project and how many workers are busy', () => {
    const view = readFileSync(new URL('../panel/src/CompletionReview.vue', import.meta.url), 'utf-8');

    expect(view).toContain('data-testid="active-list"');
    expect(view).toContain('v-for="item in state.active"');
    expect(view).toContain('data-testid="active-item"');
    expect(view).toContain('{{ item.subProject }} · {{ item.step }}');
    expect(view).toContain('data-testid="workers">Worker: {{ state.workers.busy }} / {{ state.workers.total }}');
  });

  it('lists completion candidates with nothing ticked', () => {
    const code = script('CompletionReview.vue');
    const follow = code.slice(code.indexOf('async function followScan'), code.indexOf('function applyState'));

    expect(follow).toContain('projects.value = res.projects;');
    expect(follow).toMatch(/selected\.value = \[\];/);
    expect(follow).not.toMatch(/selected\.value = res/);
  });

  it('does not let the next poll restore cleared queue logs', () => {
    const code = script('QueueReview.vue');

    expect(code).toContain('clearedThrough');
    expect(code).toMatch(/applyState\(await getQueueWorkerStatus\(\)\)/);
  });

  it('points the tag editor at the merge target before reloading', () => {
    const code = script('TagsAndStyle.vue');
    const merge = code.slice(code.indexOf('async function handleMerge'), code.indexOf('onMounted(load)'));

    expect(merge.indexOf('editingRule.value = result.targetId')).toBeGreaterThan(-1);
    expect(merge.indexOf('editingRule.value = result.targetId')).toBeLessThan(merge.indexOf('await load()'));
  });
});

describe('reviewer context in the table', () => {
  it('shows msgctxt, provenance and the stored translation next to candidates', () => {
    const template = panel('ReviewTable.vue').split('<template>')[1] ?? '';

    expect(template).toContain('unit.msgctxt');
    expect(template).toContain('current.msgctxt');
    expect(template).toContain('unit.provenance');
    expect(template).toMatch(/draftOf\(unit\)\.one \|\| !unit\.candidates\.length/);
  });
});

describe('translation runs follow their own project', () => {
  const app = script('App.vue');

  it('polls and stops with the run\'s project, not the selector', () => {
    const poll = app.slice(app.indexOf('function pollTranslation'), app.indexOf('const project = computed'));
    const stop = app.slice(app.indexOf('async function stopRun'), app.indexOf('/** The project a visible run'));

    expect(poll).toContain('runProjectId.value');
    expect(poll).not.toContain('selected.value');
    expect(stop).toContain('stopTranslation(runProjectId.value)');
    expect(stop).not.toContain('selected.value');
  });

  it('reads the owner from the progress payload and names it in the modal', () => {
    expect(app).toContain('projectId?: number | null');
    expect(app).toContain('runProjectName');
    expect(panel('App.vue')).toContain('Çevrilen proje');
  });
});

describe('ReviewTable acts only on the rows it was loaded with', () => {
  it('App passes the project the rows belong to', () => {
    const source = panel('App.vue');
    expect(source).toContain('loadedProjectId.value = requested');
    expect(source).toContain(':project-id="loadedProjectId"');
    expect(source).not.toContain(':project-id="selected"');
  });

  it('disables row actions while busy', () => {
    const source = panel('ReviewTable.vue');
    for (const handler of ['reject', 'saveOnly', 'approve(true)']) {
      expect(source, handler).toMatch(new RegExp(`:disabled="busy \\|\\| acting"\\s+@click(\\.stop)?="${handler.replace(/[()]/g, '\\$&')}"`));
    }
    // The per-row add button is also disabled for rows that are not approved.
    expect(source).toMatch(/:disabled="busy \|\| unit\.state !== 'ok'"\s+@click\.stop="addRowToGlossary\(unit\)"/);
  });

  it('keeps a draft with its base text and settles drafts against fresh rows', () => {
    const source = script('ReviewTable.vue');
    expect(source).toContain('baseOne');
    expect(source).toMatch(/dirtyCount = \(\): number => props\.units\.filter/);
    // Owner decision: a draft whose row changed underneath it is kept (rebased),
    // so saving overwrites the stored text; it is never discarded for that reason.
    expect(source).toMatch(/kept\.set\(id, \{ \.\.\.draft, baseOne: storedOne, baseMany: storedMany \}\)/);
    expect(source).not.toContain('düzenleme atıldı');
  });

  it('asks before a page or filter change drops unsaved drafts', () => {
    const source = script('App.vue');
    const goTo = source.slice(source.indexOf('function goTo'), source.indexOf('function show'));
    const show = source.slice(source.indexOf('function show'), source.indexOf('function show') + 300);
    expect(goTo).toContain('confirmDiscardDrafts()');
    expect(show).toContain('confirmDiscardDrafts()');
  });
});

describe('ReviewTable keys', () => {
  const source = script('ReviewTable.vue');

  it('lets shortcuts through a focused button, except Enter and Space', () => {
    expect(source.match(/const OWN_KEYS =\s*'([^']*)'/)![1]).not.toMatch(/\bbutton\b/);
    expect(source).toMatch(/closest\('button'\) && \(event\.key === 'Enter' \|\| event\.key === ' '\)/);
  });

  it('rejects only on Shift+R and says so', () => {
    expect(source).not.toContain("case 'r':");
    expect(source).toMatch(/case 'R':\s*\/\/[^\n]*\n\s*if \(!event\.shiftKey\) break;/);
    expect(panel('ReviewTable.vue')).toContain('Reddet (Shift+R)');
    expect(panel('App.vue')).toContain('Shift+R</kbd> Reddet');
  });
});

describe('MultiReplace search', () => {
  it('only the current search clears the searching flag', () => {
    const source = script('MultiReplace.vue');
    expect(source).toContain('if (searchTicket.isCurrent(mine)) searching.value = false;');
  });
});

describe('invisible-character legend and click-to-insert', () => {
  const template = (name: string): string => panel(name).split('<template>')[1] ?? '';

  it('mounts the legend on all three screens', () => {
    for (const name of ['ReviewTable.vue', 'GlossaryBrowser.vue', 'TranslationMemoryBrowser.vue']) {
      expect(template(name)).toContain('<Legend />');
    }
  });

  it('inserts from source markers on the review and Sözlük screens only', () => {
    for (const name of ['ReviewTable.vue', 'GlossaryBrowser.vue']) {
      expect(panel(name)).toContain('useCaretTarget');
      expect(template(name)).toMatch(/<Reveal[^>]*clickable[^>]*@insert="insertIntoTranslation"/);
    }
    expect(panel('TranslationMemoryBrowser.vue')).not.toContain('clickable');
    expect(panel('TranslationMemoryBrowser.vue')).not.toContain('@insert');
  });

  it('keeps the marker from taking focus off the field and inserts through the model', () => {
    const reveal = panel('Reveal.vue');
    expect(reveal).toContain('$event.preventDefault()');
    expect(reveal).toContain('Çeviriye eklemek için tıklayın: ');
    expect(panel('ReviewTable.vue')).toMatch(/\(key, value\) => setDraft\(unit, key, value\)/);
    expect(panel('GlossaryBrowser.vue')).toContain('draftPlural.value = value');
  });
});

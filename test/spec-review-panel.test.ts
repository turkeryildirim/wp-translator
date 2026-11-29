import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Source-shape assertions for the Çeviri İnceleme controls: each control exists
 * AND is wired to its handler or api function.
 */

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../panel/src/${name}`, import.meta.url)), 'utf-8');
const script = (name: string): string => read(name).split('<template>')[0] ?? '';
const template = (name: string): string => read(name).split('<template>').slice(1).join('<template>');

describe('tabs', () => {
  const app = script('App.vue');

  it('has Bekleyen, Fuzzy, Çevrilmiş, Çevrilmemiş and Tümü, plus the older Bloklanan and wp.org’dan', () => {
    for (const view of ['waiting', 'fuzzy', 'translated', 'untranslated', 'all', 'blocked', 'upstream']) {
      expect(app).toMatch(new RegExp(`\\{ view: '${view}', label:`));
    }
    expect(app).toContain("label: 'Fuzzy'");
    // One badge per tab, from the server's counts.
    expect(template('App.vue')).toContain('counts[option.view]');
    expect(read('api.ts')).toMatch(/\| 'fuzzy'/);
  });

  it('re-applies the search to the tab it changes to', () => {
    const show = app.slice(app.indexOf('function show('), app.indexOf('function show(') + 260);
    expect(show).toContain('filter.value = view');
    expect(show).toContain('void load()');
    // `load` snapshots view + search + scope + case together.
    expect(app).toMatch(/function currentFilter\(\)[^}]*view: filter\.value, search: search\.value, caseSensitive: caseSensitive\.value, scope: scope\.value/);
  });

  it('offers search scope kaynak / çeviri / her ikisi and the case toggle', () => {
    const view = template('App.vue');
    expect(view).toContain('Kaynak + Çeviri');
    expect(view).toContain('Yalnızca Kaynak');
    expect(view).toContain('Yalnızca Çeviri');
    expect(view).toContain('Harf duyarlı');
  });
});

describe('table', () => {
  const view = template('ReviewTable.vue');

  it('has status, source, translation and an actions column with both buttons', () => {
    for (const heading of ['Durum', 'Kaynak', 'Çeviri', 'İşlemler']) {
      expect(view).toMatch(new RegExp(`<th[^>]*>${heading}</th>`));
    }
    expect(view).toMatch(/@click\.stop="addRowToGlossary\(unit\)"[^>]*>\s*Sözlüğe ekle/);
    expect(view).toMatch(/@click\.stop="clearRow\(unit\)"[^>]*>\s*Temizle/);
  });

  it('only enables "Sözlüğe ekle" for approved rows, with a hint otherwise', () => {
    expect(view).toContain(`:disabled="busy || unit.state !== 'ok'"`);
    expect(script('ReviewTable.vue')).toContain('Yalnızca onaylı çeviriler Sözlüğe eklenebilir');
  });

  it('"Temizle" empties the translation through the same save action as Reddet', () => {
    const code = script('ReviewTable.vue');
    const clear = code.slice(code.indexOf('async function clearRow'), code.indexOf('async function clearRow') + 300);
    expect(clear).toContain("saveUnit(unit.id, { msgstr: '', msgstrPlural: '' })");
  });

  it('marks fuzzy rows', () => {
    expect(view).toContain("unit.suggestion === 'fuzzy'");
  });
});

describe('the screen is frozen during PO download, publish and reload', () => {
  const app = script('App.vue');
  const view = template('App.vue');

  it('binds one overlay to all three', () => {
    expect(app).toMatch(/const frozenLabel = computed\([\s\S]*downloading\.value[\s\S]*publishing\.value[\s\S]*reloading\.value/);
    expect(view).toMatch(/<div\s+v-if="frozenLabel"\s+class="freeze-overlay"/);
    expect(view).toContain('class="inline-spinner"');
    expect(view).toContain('{{ frozenLabel }}');
  });

  it('sets and releases each flag around its work, success or error', () => {
    const download = app.slice(app.indexOf('async function downloadPo()'), app.indexOf('async function downloadPoFile'));
    expect(download).toContain('downloading.value = true');
    expect(download).toMatch(/finally \{\s*downloading\.value = false/);

    const publish = app.slice(app.indexOf('async function publishToWpOrg'), app.indexOf('function onChanged'));
    expect(publish).toContain('publishing.value = true');
    expect(publish).toMatch(/finally \{\s*publishing\.value = false/);

    const reload = app.slice(app.indexOf('async function reload()'), app.indexOf('function formatProjectName'));
    expect(reload).toContain('reloading.value = true');
    expect(reload).toMatch(/finally \{\s*reloading\.value = false/);
  });

  it('keeps the shortcuts of the table out while frozen', () => {
    expect(view).toContain(`:busy="loading || frozenLabel !== ''"`);
  });

  it('has the buttons: open on wp.org, PO İndir, wp.org’a Gönder, Yenile, Sil', () => {
    expect(view).toContain('wp.org’da Aç');
    expect(view).toMatch(/@click="downloadPo"/);
    expect(view).toContain('PO İndir');
    expect(view).toMatch(/@click="publishToWpOrg"/);
    expect(view).toMatch(/@click="reload"/);
    expect(view).toMatch(/@click="dropProject"[^>]*>\s*🗑️ Sil/);
  });
});

describe('the inspector', () => {
  const view = template('ReviewTable.vue');
  const code = script('ReviewTable.vue');

  it('has Kopyala, Reddet, Kaydet, Kaydet & Onayla, each wired', () => {
    expect(view).toMatch(/@click="copySource"[^>]*>\s*Kopyala/);
    expect(view).toMatch(/@click="reject"[^>]*>\s*Reddet/);
    expect(view).toMatch(/@click="saveOnly"[^>]*>\s*Kaydet\s/);
    expect(view).toMatch(/@click="approve\(true\)"[^>]*>\s*Kaydet & Onayla/);
  });

  it('shows references and developer comments', () => {
    expect(view).toContain('detail.refs');
    expect(view).toContain('detail.extractedComments');
    expect(view).toContain('Geliştirici Notu');
    expect(view).toContain('Dosya Konumu');
  });

  it('adds to Sözlük with a part-of-speech select', () => {
    expect(view).toContain('v-model="singlePos"');
    expect(view).toContain('POS_OPTIONS');
    expect(view).toMatch(/@click="addCurrentToGlossary"/);
  });

  it('has three separate labelled suggestion lists, each applying with one click', () => {
    for (const list of ['sozluk', 'termbank', 'aimemory']) {
      expect(view).toContain(`data-list="${list}"`);
    }
    expect(view).toMatch(/data-list="sozluk"[\s\S]*Sözlük[\s\S]*data-list="termbank"[\s\S]*Terim Bankası[\s\S]*data-list="aimemory"[\s\S]*AI Hafızası/);
    expect(view).toContain('@click="applyGlossaryTerm(gt)"');
    expect(view).toContain('@click="applyTmSuggestion(sug)"');
    expect(view).toContain('@click="applyAiMemory(memory)"');
    expect(view).toContain('detail.aiMemory');
    expect(code).toContain('function applyAiMemory');
  });

  it('shows a tool picker only when several tools are enabled, and sends the choice', () => {
    expect(view).toMatch(/<select\s+v-if="tools\.length > 1"\s+v-model="aiTool"/);
    expect(code).toContain('enabledAgents()');
    expect(code).toMatch(/requestSingleProposal\(props\.projectPath, \{ \.\.\.unit, comments \}, engine, model\)/);
    expect(read('api.ts')).toMatch(/requestSingleProposal[\s\S]*model\?: string[\s\S]*\.\.\.\(model \? \{ model \} : \{\}\)/);
  });
});

describe('invisible characters in the inspector', () => {
  const view = template('ReviewTable.vue');

  it('shows the legend and lets source markers insert into the translation', () => {
    expect(view).toContain('<Legend />');
    expect(view).toContain('<Reveal :value="current.msgid" clickable @insert="insertIntoTranslation" />');
    expect(view).toContain('<Reveal :value="current.msgidPlural" clickable @insert="insertIntoTranslation" />');
    // The table's own source column only inserts for the row whose editor is open.
    expect(view).toContain(':clickable="index === cursor"');
    expect(view).toContain(':ref="setEditor"');
    expect(view).toContain(':ref="bindMany"');
  });
});

describe('bulk actions', () => {
  const app = script('App.vue');
  const view = template('App.vue');

  it('offers Onayla, Onayı kaldır, Çevirileri sil, the two fills and AI ile çevir', () => {
    for (const label of [
      "approve: 'Onayla'",
      "unapprove: 'Onayı kaldır'",
      "clear: 'Çevirileri sil'",
      "fill_sozluk: 'Sözlükten doldur'",
      "fill_termbank: 'Terim Bankası’ndan doldur'",
      "translate: 'AI ile çevir'",
    ]) {
      expect(app).toContain(label);
    }
  });

  it('passes the store to the fill route as `from`', () => {
    expect(app).toContain("'glossary', target, action === 'fill_sozluk' ? 'sozluk' : 'termbank'");
    expect(read('api.ts')).toMatch(/\.\.\.\(from \? \{ from \} : \{\}\)/);
    expect(read('api.ts')).toContain("'unapprove'");
  });

  it('lists only enabled AI tools in the bulk dialog', () => {
    expect(view).toContain('v-for="agent in activeAiAgents"');
    expect(view).not.toContain('(activeAiAgents.length ? activeAiAgents : aiAgents)');
  });

  it('offers "select the whole filter" only when the filter has more rows than the page', () => {
    expect(view).toMatch(/v-if="total > units\.length"[\s\S]*Filtredeki \{\{ total\.toLocaleString\('tr'\) \}\} kaydın tümünü seç/);
    // The header checkbox selects the current page.
    expect(template('ReviewTable.vue')).toContain('@change="toggleSelectAll(');
  });
});

describe('proje ekle', () => {
  it('accepts several tags and says what came in', () => {
    const view = read('AddProject.vue');
    expect(view).toContain('chosen.includes(tag.id)');
    expect(view).toContain('addProject(url.value.trim(), chosen.value)');
    expect(view).toContain('result.suggestions');
  });
});

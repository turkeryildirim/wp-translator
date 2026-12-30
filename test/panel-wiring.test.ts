import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const read = (name: string): string =>
  readFileSync(fileURLToPath(new URL(`../panel/src/${name}`, import.meta.url)), 'utf-8');
const template = (name: string): string => read(name).split('<template>').slice(1).join('<template>');
const script = (name: string): string => read(name).split('<template>')[0] ?? '';

describe('navigation follows the owner naming', () => {
  const app = read('App.vue');

  it('opens the trusted-project store (pos IS NULL) as Terim Bankası and the owner glossary (pos IS NOT NULL) as Sözlük', () => {
    expect(app).toMatch(/screen: 'glossary' as const,\s*label: 'Terim Bankası'/);
    expect(app).toMatch(/screen: 'tm' as const,\s*label: 'Sözlük'/);
    expect(app).toMatch(/<TranslationMemoryBrowser v-else-if="screen === 'glossary'"/);
    expect(app).toMatch(/<GlossaryBrowser v-else-if="screen === 'tm'"/);
  });

  it('asks each browser for the kind its screen is about', () => {
    expect(read('TranslationMemoryBrowser.vue')).toContain("kind: 'memory'");
    expect(read('GlossaryBrowser.vue')).toContain("kind: 'term'");
  });

  it('titles each screen with its navigation label', () => {
    expect(template('TranslationMemoryBrowser.vue')).toContain('<h1 class="page-title">Terim Bankası</h1>');
    expect(template('GlossaryBrowser.vue')).toContain('<h1 class="page-title">Sözlük</h1>');
  });

  it('copies Terim Bankası rows into Sözlük ("Sözlüğe Ekle"), never the other way round', () => {
    const view = template('TranslationMemoryBrowser.vue');
    expect(view).toContain('Sözlüğe Ekle');
    expect(view).not.toMatch(/Terim Bankası’na (Ekle|Aktar)|\+ Terim Bankası/);
  });
});

describe('the review table', () => {
  const review = template('ReviewTable.vue');

  it('only offers add-to-terminology for approved rows, per row and in the inspector', () => {
    expect(review).toContain(`:disabled="busy || unit.state !== 'ok'"`);
    expect(review).toContain(`current.state !== 'ok'`);
    expect(script('ReviewTable.vue')).toContain('skippedNotApproved');
    expect(script('App.vue')).toContain('skippedNotApproved');
  });

  it('shows warnings in the row and the inspector, apart from the blocked marker', () => {
    expect(review).toContain('unit.warnings.length > 0');
    expect(review).toContain('current.warnings.length > 0');
    expect(review).toContain('class="warning-box"');
    // Not the red alert box, and no exception button for a warning.
    const box = review.slice(review.indexOf('class="warning-box"'), review.indexOf('English Source Box'));
    expect(box).not.toContain('skipCheck');
    expect(box).not.toContain('alert-danger-box');
  });

  it('shows the upstream translation only when it is known and differs', () => {
    const code = script('ReviewTable.vue');
    expect(code).toContain('upstreamMsgstr');
    expect(code).toMatch(/!fetched\?\.upstreamMsgstr\) return null/);
    expect(review).toContain('v-if="upstreamText"');
    expect(code).not.toContain('bu satır sonradan değiştirildi');
  });

  it('sends the developer note with a single proposal and shows a failed job as an error', () => {
    const code = script('ReviewTable.vue');
    expect(code).toContain('extractedComments');
    expect(code).toContain('comments');
    expect(code).toMatch(/notify\('error', 'AI önerisi alınamadı: '/);
    expect(read('api.ts')).toMatch(/if \(state\.error\) throw new Error\(state\.error\)/);
    expect(read('api.ts')).toMatch(/\.\.\.\(unit\.comments \? \{ comments: unit\.comments \} : \{\}\)/);
  });
});

describe('click-to-insert from source markers', () => {
  it('Reveal emits the raw characters of a marker and is clickable only on request', () => {
    const reveal = template('Reveal.vue');
    expect(reveal).toContain(`emit('insert', segment.raw ?? '')`);
    expect(reveal).toContain(':class="{ pickable: clickable }"');
    expect(script('Reveal.vue')).toContain('clickable?: boolean');
  });

  it('ReviewTable and GlossaryBrowser remember the focused translation field', () => {
    for (const name of ['ReviewTable.vue', 'GlossaryBrowser.vue']) {
      expect(template(name)).toContain(`caret.remember('one')`);
      expect(template(name)).toContain(`caret.remember('many')`);
    }
    expect(script('ReviewTable.vue')).toContain('caret.reset()');
  });

  it('the Sözlük panel previews an editable source that holds invisible characters', () => {
    expect(template('GlossaryBrowser.vue')).toContain('hasInvisible(draftSource)');
    expect(template('GlossaryBrowser.vue')).toContain('hasInvisible(draftSourcePlural)');
  });
});

describe('server fields reach the panel', () => {
  it('says how many rows a translate run skipped because the owner changed them', () => {
    expect(read('api.ts')).toContain('skippedChanged: number');
    expect(template('TranslateModal.vue')).toContain('satır siz değiştirdiğiniz için atlandı');
    expect(read('App.vue')).toContain('satır siz değiştirdiğiniz için atlandı');
  });

  it('reports cleared rows after a replace', () => {
    expect(read('api.ts').match(/cleared: number/g)!.length).toBeGreaterThanOrEqual(2);
    // The review screen mounts MultiReplace pinned to the project on screen.
    expect(read('App.vue')).toMatch(/<MultiReplace[\s\S]{0,120}:project-id="loadedProjectId"/);
    expect(read('MultiReplace.vue')).toContain('res.cleared');
  });

  it('tells the owner a merge appends style guides (drops none) and may overwrite the official flag', () => {
    const tags = read('TagsAndStyle.vue');
    expect(read('api.ts')).not.toContain('droppedStyleGuide');
    expect(tags).toContain("preview.styleGuide === 'merged'");
    expect(tags).toContain('data-testid="style-merged"');
    expect(tags).toContain('data-testid="official-warning"');
  });

  it('counts already-settled queue rows apart from the ones this run decided', () => {
    expect(read('api.ts')).toContain('alreadyApproved: number');
    expect(template('QueueReview.vue')).toContain('state.alreadyApproved');
    expect(template('QueueReview.vue')).toContain('state.alreadyRejected');
  });
});

describe('trusted sources: Terim Bankası\'nı Eşitle', () => {
  const code = script('TrustedSources.vue');
  const view = template('TrustedSources.vue');

  it('offers a sync for everything and for the picked sources, and a stop', () => {
    expect(view).toContain("Terim Bankası\\'nı Eşitle");
    expect(view).toContain('@click="runSync()"');
    expect(view).toContain('@click="runSync([...picked])"');
    expect(view).toContain('data-testid="sync-stop"');
    expect(code).toContain('stopSyncRun');
  });

  it('cleans its polling up on unmount and polls one request at a time', () => {
    const unmount = code.slice(code.indexOf('onUnmounted(() => {'));
    expect(unmount).toContain('clearSyncTimer()');
    expect(code).toContain('setTimeout(pollSync');
    expect(code).not.toMatch(/setInterval\(pollSync/);
  });

  it('refreshes the list afterwards, so lastSyncedAt is current, and shows errors', () => {
    const finish = code.slice(code.indexOf('async function finishSync'), code.indexOf('async function runSync'));
    expect(finish).toContain('await load()');
    expect(view).toContain('data-testid="sync-errors"');
  });
});

describe('panel review fixes', () => {
  it('whole-filter bulk actions use the applied snapshot, not the live inputs', () => {
    for (const name of ['GlossaryBrowser.vue', 'TranslationMemoryBrowser.vue']) {
      const code = script(name);
      expect(code, name).toMatch(/const applied = ref<Record<string, string>>/);
      expect(code, name).toContain('glossaryFilter(applied.value)');
      expect(code, name).not.toContain('glossaryFilter(filterParams())');
      expect(code, name).toMatch(/\.\.\.applied\.value,\s*limit/);
      expect(code, name).toMatch(/function applyFilters\(\): void \{\s*applied\.value = filterParams\(\);\s*selection\.clear\(\);/);
    }
  });

  it('steps back a page when the last rows of the last page are gone', () => {
    expect(script('GlossaryBrowser.vue')).toContain('page.value > lastPage');
    expect(script('TranslationMemoryBrowser.vue')).toContain('page.value > lastPage');
    expect(script('AiMemory.vue')).toContain('page.value > lastPage');
    expect(script('SystemLogs.vue')).toContain('page.value > lastPage');
  });

  it('resets the log page when the category changes', () => {
    expect(template('SystemLogs.vue')).toMatch(/v-model="filterCategory"\s*@change="page = 1"/);
  });

  it('keeps the tag dropdown count to the store the screen shows', () => {
    expect(template('TranslationMemoryBrowser.vue')).toContain('tag.memoryEntries');
    expect(template('TrustedSources.vue')).not.toContain('tag.entries');
  });

  it('review table ignores keys while busy, ignores key repeat and guards in-flight actions', () => {
    const code = script('ReviewTable.vue');
    const onKey = code.slice(code.indexOf('function onKey'));
    expect(onKey.indexOf('if (props.busy) return;')).toBeGreaterThan(-1);
    expect(onKey.indexOf('if (props.busy) return;')).toBeLessThan(onKey.indexOf('if (editing.value)'));
    expect(onKey).toContain('event.repeat');
    for (const fn of ['reject', 'clearRow', 'approve', 'saveOnly']) {
      const body = code.slice(code.indexOf(`async function ${fn}(`));
      expect(body.slice(0, 400), fn).toContain('acting.value');
    }
    expect(code).toContain('acting.value = false;');
    expect(code).not.toContain('blocked[0]!.rule');
  });

  it('App guards runBulk, clears the screen after the last project is deleted and locks the project while replacing', () => {
    const code = script('App.vue');
    expect(code).toMatch(/if \(bulkRunning\.value\) return;/);
    expect(code).toMatch(/units\.value = \[\];[\s\S]*loadedProjectId\.value = null;/);
    const view = template('App.vue');
    expect(view).toContain('@busy="replaceBusy = $event"');
    expect(view).toMatch(/aria-label="Proje"\s*:disabled="replaceBusy"/);
  });

  it('MultiReplace reports busy and does not report a half-run job as success after unmount', () => {
    const code = script('MultiReplace.vue');
    expect(code).toContain("(e: 'busy', busy: boolean)");
    expect(code).toContain("watch(busy, (value) => emit('busy', value))");
    expect(code).toMatch(/if \(!alive && \(!progress\.value \|\| progress\.value\.state === 'running'\)\) return;/);
    expect(template('MultiReplace.vue')).toContain('stateLabel(m.state)');
  });

  it('TrustedSources covers single actions in busy, clears the selection and resets stoppingSync', () => {
    const code = script('TrustedSources.vue');
    expect(code).toMatch(/addingSource\.value \|\|\s*acting\.value/);
    expect(code).toMatch(/stoppingSync\.value = false;\s*return;/);
    expect(code).toMatch(/picked\.value = new Set\(\);\s*await load\(\);\s*notify\('ok', `\$\{targetSources\.length\}/);
  });

  it('shows one success toast per call: the component message, not a generic api label', () => {
    const api = read('api.ts');
    expect(api).not.toContain("'Sözlüğe ekle',\n  );");
    expect(api).not.toContain("'Kayıtlar Sözlük’e eklendi'");
    expect(api).not.toContain("'AI ayarları kaydedildi'");
    expect(api).not.toContain("'WordPress.org çerezi kaydedildi'");
  });

  it('lets the topbar and the inspector wrap instead of clipping', () => {
    const css = read('style.css');
    expect(css).toMatch(/header\.review-topbar \{\s*min-height: 56px;\s*flex-wrap: wrap;/);
    expect(css).toMatch(/aside\.inspector-panel select \{ max-width: 100%/);
  });
});

describe('İşlemdeki Projeler', () => {
  const table = read('PipelineTable.vue');

  it.each([
    ['CompletionReview.vue', 'completion', 'resumeCompletion'],
    ['QueueReview.vue', 'queue', 'resumeQueueWorker'],
  ])('%s shows the shared table, polls it with the status and confirms before resuming', (file, kind, call) => {
    expect(template(file)).toContain(`<PipelineTable ref="pipeline" kind="${kind}" :disabled="busy || noEngine" @resume="handleResume" @run="storedRun = $event" />`);
    expect(script(file)).toContain('pipeline.value?.poll(state.value.running)');
    const resume = script(file).split('async function handleResume')[1]!.split('async function')[0]!;
    expect(resume.indexOf('confirm(')).toBeGreaterThan(-1);
    expect(resume.indexOf('confirm(')).toBeLessThan(resume.indexOf(`${call}(`));
    expect(resume).toContain('pickedAgent.value');
  });

  it('is titled, loads on mount, and says what is not retried', () => {
    expect(table).toContain('İşlemdeki Projeler');
    expect(table).toContain('onMounted(refresh)');
    expect(table).toContain('Kaldığı yerden devam et ({{ count(view.run.resumableCount) }} proje)');
    expect(table).toContain('overflow-x: auto');
    expect(table).toContain('Projeler taranıyor…');
    expect(table).toContain('noun="proje"');
    expect(table).toContain('%{{ Math.floor(p.percent) }}');
    expect(table).toContain('open.value = []');
    expect(read('Pager.vue')).toContain("{{ noun ?? 'girdi' }}");
    expect(table).toContain('Doğrulanamadı');
    expect(table).toContain('yeniden denenmez');
    expect(table).toContain(':aria-expanded="open.includes(p.id)"');
    for (const label of ['Güncel:', 'Bekleyen:', 'Fuzzy:', 'Çevrilmemiş:']) expect(table).toContain(label);
  });
});

describe('resume confirmations', () => {
  it.each(['CompletionReview.vue', 'QueueReview.vue'])('%s names the tool and model and preselects the stored tool', (file) => {
    const code = script(file);
    const resume = code.split('async function handleResume')[1]!.split('async function')[0]!;
    expect(resume).toContain('${agent.name} / ${');
    expect(code).toContain('engineTouched');
    expect(code).toContain('storedRun');
    expect(template(file)).toContain('@change="engineTouched = true"');
  });

  it('the queue one prints the stored run\'s three options', () => {
    const resume = script('QueueReview.vue').split('async function handleResume')[1]!.split('async function')[0]!;
    for (const key of ['autoApprove', 'autoReject', 'autoUpdate']) expect(resume).toContain(`onOff(run.config.${key}`);
  });
});

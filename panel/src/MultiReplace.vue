<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue';
import {
  listProjects,
  searchMultiReplace,
  startMultiReplace,
  fetchMultiReplaceProgress,
  collectMultiReplaceJob,
  type Project,
  type MultiSearchMatch,
  type MultiReplaceProgress,
  type MultiReplaceExecuteResult,
} from './api.ts';
import { notify } from './notify.ts';
import { createTicket } from './ticket.ts';

/**
 * Standalone (the Toplu Bul & Değiştir screen) or embedded in the review screen:
 * with `projectId` set the project picker is hidden and every search and replace
 * is restricted to that one project.
 */
const props = defineProps<{ projectId?: number; projectName?: string }>();
const emit = defineEmits<{ (e: 'changed'): void; (e: 'busy', busy: boolean): void }>();

const fixed = computed(() => props.projectId !== undefined);

const projects = ref<Project[]>([]);
/** 'all' = every project; 'selected' = only the ticked ones. */
const projectScope = ref<'all' | 'selected'>('all');
const pickedProjects = ref<Set<number>>(new Set());
const projectFilter = ref('');

const sourceText = ref('');
const findText = ref('');
const replaceText = ref('');
const caseSensitive = ref(true);
const targetScope = ref<'all' | 'singular' | 'plural'>('all');

const searching = ref(false);
const replacing = ref(false);
const hasSearched = ref(false);
/** Every control is locked while a search or a replace is in flight. */
const busy = computed(() => searching.value || replacing.value);
// The embedding screen locks the project selector while a job runs.
watch(busy, (value) => emit('busy', value));

/** Turkish label of a unit state, as the review screen names it. */
const STATE_LABELS: Record<string, string> = { ok: 'Onaylı', review: 'Bekliyor', untranslated: 'Boş' };
const stateLabel = (state: string): string => STATE_LABELS[state] ?? state;

const matches = ref<MultiSearchMatch[]>([]);
const totalCount = ref(0);
const projectCount = ref(0);
const selectedIds = ref<Set<number>>(new Set());
/** The whole match set is selected (server-side), not just the listed rows. */
const allMatching = ref(false);

const progress = ref<MultiReplaceProgress | null>(null);
const lastResult = ref<MultiReplaceExecuteResult | null>(null);

/** The most rows the preview lists; beyond it "select all matching" covers the rest. */
const PREVIEW_LIMIT = 500;
const POLL_MS = 400;
let alive = true;

onMounted(async () => {
  if (fixed.value) return;
  try {
    projects.value = await listProjects();
  } catch (err) {
    console.error('Projeler yüklenemedi:', err);
  }
});

onBeforeUnmount(() => {
  alive = false;
  emit('busy', false);
});

const visibleProjects = computed(() => {
  const needle = projectFilter.value.trim().toLocaleLowerCase('tr');
  if (!needle) return projects.value;
  return projects.value.filter((p) =>
    (p.name || p.projectPath).toLocaleLowerCase('tr').includes(needle),
  );
});

function togglePicked(id: number) {
  if (pickedProjects.value.has(id)) pickedProjects.value.delete(id);
  else pickedProjects.value.add(id);
}

const isAllSelected = computed(
  () => matches.value.length > 0 && matches.value.every((m) => selectedIds.value.has(m.id)),
);

const isIndeterminate = computed(() => {
  const count = matches.value.filter((m) => selectedIds.value.has(m.id)).length;
  return count > 0 && count < matches.value.length;
});

const selectedCount = computed(() => (allMatching.value ? totalCount.value : selectedIds.value.size));
const truncated = computed(() => totalCount.value > matches.value.length);

function toggleSelectAll(event: Event) {
  const checked = (event.target as HTMLInputElement).checked;
  allMatching.value = false;
  if (checked) {
    for (const m of matches.value) selectedIds.value.add(m.id);
  } else {
    selectedIds.value.clear();
  }
}

function toggleSelect(id: number) {
  if (busy.value) return;
  allMatching.value = false;
  if (selectedIds.value.has(id)) selectedIds.value.delete(id);
  else selectedIds.value.add(id);
}

function selectAllMatching() {
  for (const m of matches.value) selectedIds.value.add(m.id);
  allMatching.value = true;
}

function clearSelection() {
  allMatching.value = false;
  selectedIds.value.clear();
}

/**
 * The query that was previewed. Execution sends this, never the live form: a
 * field edited after the preview would otherwise change what "Tümünü Değiştir"
 * does to rows the owner never saw.
 */
interface FrozenQuery {
  projectIds?: number[];
  sourceText?: string;
  findText: string;
  replaceText: string;
  caseSensitive: boolean;
  targetScope: 'all' | 'singular' | 'plural';
}

const frozen = ref<FrozenQuery | null>(null);

/** Drop a reply that a newer search, or a changed input, has overtaken. */
const searchTicket = createTicket();

function snapshotQuery(find: string): FrozenQuery {
  const source = sourceText.value.trim();
  const projectIds = fixed.value
    ? [props.projectId!]
    : projectScope.value === 'selected'
      ? [...pickedProjects.value]
      : undefined;
  return {
    ...(projectIds ? { projectIds } : {}),
    ...(source ? { sourceText: source } : {}),
    findText: find,
    replaceText: replaceText.value,
    caseSensitive: caseSensitive.value,
    targetScope: targetScope.value,
  };
}

function clearResults(): void {
  searchTicket.next();
  frozen.value = null;
  matches.value = [];
  selectedIds.value.clear();
  allMatching.value = false;
  hasSearched.value = false;
  totalCount.value = 0;
  projectCount.value = 0;
}

// Any input changing makes the shown rows an answer to a different question.
watch(
  [projectScope, pickedProjects, () => props.projectId, sourceText, findText, replaceText, caseSensitive, targetScope],
  clearResults,
  { deep: true },
);

async function handleSearch() {
  const find = findText.value.trim();
  if (!find) {
    notify('error', 'Lütfen aranacak çeviri metnini girin.');
    return;
  }
  if (!fixed.value && projectScope.value === 'selected' && pickedProjects.value.size === 0) {
    notify('error', 'Lütfen en az bir proje seçin.');
    return;
  }

  const mine = searchTicket.next();
  const query = snapshotQuery(find);
  searching.value = true;
  selectedIds.value.clear();
  allMatching.value = false;
  try {
    const res = await searchMultiReplace({ ...query, limit: PREVIEW_LIMIT });
    if (!searchTicket.isCurrent(mine)) return;
    frozen.value = query;
    matches.value = res.matches;
    totalCount.value = res.total;
    projectCount.value = res.projectCount;
    hasSearched.value = true;
  } catch (err) {
    console.error('Toplu arama hatası:', err);
    notify('error', 'Arama sırasında bir hata oluştu.');
  } finally {
    if (searchTicket.isCurrent(mine)) searching.value = false;
  }
}

function handleReset() {
  sourceText.value = '';
  findText.value = '';
  replaceText.value = '';
  lastResult.value = null;
  clearResults();
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Starts the replace job and polls its progress until it ends. The controls stay
 * locked (`replacing`) for the whole time; the summary is shown afterwards.
 */
async function runReplace(query: FrozenQuery, unitIds: number[] | undefined): Promise<void> {
  replacing.value = true;
  progress.value = null;
  lastResult.value = null;
  try {
    const { job } = await startMultiReplace({ ...query, ...(unitIds ? { unitIds } : {}) });
    let failures = 0;
    while (alive) {
      await wait(POLL_MS);
      try {
        const state = await fetchMultiReplaceProgress(job);
        failures = 0;
        progress.value = state;
        if (state.state !== 'running') break;
      } catch (err) {
        failures += 1;
        if (failures >= 5) throw err;
      }
    }
    // Unmounted while the job is still running: the counts are partial, so report nothing.
    if (!alive && (!progress.value || progress.value.state === 'running')) return;

    // Free the server's ticket; the outcome is already in the progress.
    void collectMultiReplaceJob(job).catch(() => {});

    const last = progress.value;
    if (!last) return;
    lastResult.value = last.result;
    if (last.state === 'failed') {
      notify('error', last.error ?? 'Toplu değiştirme yarıda kaldı.');
    } else {
      const res = last.result;
      notify(
        res.blocked > 0 ? 'error' : 'ok',
        `${res.changed} kayıt güncellendi (${res.projectCount} projede).${res.skipped > 0 ? ` ${res.skipped} kayıt önizlemeden sonra değiştiği için atlandı.` : ''}${res.blocked > 0 ? ` (${res.blocked} kayıt kalite kontrolüne takıldı)` : ''}${res.cleared > 0 ? ` ${res.cleared} kayıt boşaldığı için çevrilmemiş duruma döndü.` : ''}`,
      );
    }
    if (last.result.changed > 0) emit('changed');
  } catch (err) {
    console.error('Toplu değiştirme hatası:', err);
    notify('error', 'Değiştirme sırasında bir hata oluştu.');
  } finally {
    replacing.value = false;
  }
  // Refresh the preview: replaced rows no longer match.
  if (alive) await handleSearch();
}

async function handleReplaceSelected() {
  const query = frozen.value;
  if (!query) {
    notify('error', 'Önce arama yapıp sonuçları önizleyin.');
    return;
  }
  if (selectedCount.value === 0) {
    notify('error', 'Lütfen değiştirilecek en az bir satır seçin.');
    return;
  }

  const ok = confirm(
    `Seçilen ${selectedCount.value} adet çeviri kaydında "${query.findText}" ifadesi "${query.replaceText}" ile değiştirilecek.\n\nİşlem yapılan satırlar inceleme durumuna alınacaktır. Devam etmek istiyor musunuz?`,
  );
  if (!ok) return;

  // Every match selected: the server walks the whole match set; otherwise the picked ids.
  await runReplace(query, allMatching.value ? undefined : Array.from(selectedIds.value));
}

async function handleReplaceAll() {
  const query = frozen.value;
  if (!query) {
    notify('error', 'Önce arama yapıp sonuçları önizleyin.');
    return;
  }
  if (totalCount.value === 0) {
    notify('error', 'Değiştirilecek eşleşme bulunmuyor.');
    return;
  }

  const ok = confirm(
    `DİKKAT: Filtrelenen ${projectCount.value} projedeki TÜM ${totalCount.value} eşleşmede:\n"${query.findText}" -> "${query.replaceText}"\nşeklinde toplu değişiklik yapılacak.\n\nDevam etmek istiyor musunuz?`,
  );
  if (!ok) return;

  await runReplace(query, undefined);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * A regex for `find` by the same rule as the server: exact when case-sensitive;
 * otherwise Turkish pairing (İ with i, I with ı), every other letter in both cases.
 * The `i` flag is not used because it would fold I to i.
 */
function findPattern(find: string, exact: boolean): RegExp {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\-]/g, '\\$&');
  let source = '';
  for (const ch of find) {
    if (exact) source += esc(ch);
    else if (ch === 'i' || ch === 'İ') source += '[iİ]';
    else if (ch === 'ı' || ch === 'I') source += '[ıI]';
    else {
      const forms = new Set([ch]);
      if ([...ch.toLowerCase()].length === 1) forms.add(ch.toLowerCase());
      if ([...ch.toUpperCase()].length === 1) forms.add(ch.toUpperCase());
      source += forms.size === 1 ? esc(ch) : `[${[...forms].map(esc).join('')}]`;
    }
  }
  return new RegExp(source, 'gu');
}

/** `text` as safe HTML with every match of `re` wrapped in a `<mark>`. */
function markMatches(text: string, re: RegExp, cls: string): string {
  let out = '';
  let last = 0;
  for (const m of text.matchAll(re)) {
    if (m[0] === '') continue;
    out += escapeHtml(text.slice(last, m.index)) + `<mark class="${cls}">${escapeHtml(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + escapeHtml(text.slice(last));
}

function highlightFind(text: string): string {
  const query = frozen.value;
  if (!text || !query?.findText) return escapeHtml(text);
  return markMatches(text, findPattern(query.findText, query.caseSensitive), 'highlight-find');
}

function highlightReplace(text: string): string {
  const query = frozen.value;
  if (!text || !query?.replaceText) return escapeHtml(text);
  return markMatches(text, findPattern(query.replaceText, true), 'highlight-replace');
}
</script>

<template>
  <div class="workspace-screen multi-replace-screen" :class="{ embedded: fixed }">
    <!-- Header -->
    <header class="screen-header">
      <div class="header-content">
        <h1 class="header-title">
          <span v-if="fixed">Bu projede Bul & Değiştir</span>
          <span v-else>Toplu Bul & Değiştir</span>
          <span v-if="hasSearched" class="badge-counter">
            <template v-if="fixed">{{ totalCount.toLocaleString('tr') }} Eşleşme</template>
            <template v-else>{{ projectCount }} Projede {{ totalCount.toLocaleString('tr') }} Eşleşme</template>
          </span>
        </h1>
        <p v-if="fixed" class="header-subtitle" data-testid="fixed-project-note">
          Değişiklik yalnızca <b>{{ projectName || 'bu proje' }}</b> projesine uygulanır; başka hiçbir projeye dokunulmaz.
        </p>
        <p v-else class="header-subtitle">
          Birden çok projede aynı anda kaynak metin veya hatalı çeviriyi arayın; tek seferde seçerek veya topluca tutarlı hale getirin.
        </p>
      </div>
    </header>

    <!-- Step 1: Search Form Card -->
    <div class="search-panel">
      <div class="form-grid">
        <!-- Project Scope (hidden when the host fixes the project) -->
        <div v-if="!fixed" class="form-group project-group">
          <label class="form-label">Proje Kapsamı</label>
          <div class="scope-radios">
            <label class="checkbox-label">
              <input v-model="projectScope" type="radio" value="all" :disabled="busy" />
              <span>Tüm projeler ({{ projects.length }})</span>
            </label>
            <label class="checkbox-label">
              <input v-model="projectScope" type="radio" value="selected" :disabled="busy" />
              <span>Seçili projeler ({{ pickedProjects.size }})</span>
            </label>
          </div>
          <template v-if="projectScope === 'selected'">
            <input
              v-model="projectFilter"
              type="text"
              placeholder="Proje ara…"
              class="form-input"
              :disabled="busy"
            />
            <div class="project-picker" data-testid="project-picker">
              <label v-for="p in visibleProjects" :key="p.id" class="checkbox-label">
                <input
                  type="checkbox"
                  :checked="pickedProjects.has(p.id)"
                  :disabled="busy"
                  @change="togglePicked(p.id)"
                />
                <span>{{ p.name || p.projectPath }}</span>
              </label>
            </div>
          </template>
        </div>

        <!-- Optional Source Text Filter -->
        <div class="form-group source-group">
          <label class="form-label">
            Kaynak Metin Filtresi <span class="label-hint">(İsteğe bağlı msgid)</span>
          </label>
          <input
            v-model="sourceText"
            type="text"
            placeholder="Örn: post (yalnızca kaynakta bu geçenleri filtreler)"
            class="form-input"
            :disabled="busy"
            @keydown.enter="handleSearch"
          />
        </div>

        <!-- Find Text (Current / Wrong translation) -->
        <div class="form-group find-group">
          <label class="form-label">
            Hatalı / Aranan Çeviri <span class="label-required">* (find)</span>
          </label>
          <input
            v-model="findText"
            type="text"
            placeholder="Örn: girdi"
            class="form-input"
            :disabled="busy"
            @keydown.enter="handleSearch"
          />
        </div>

        <!-- Replace Text (Correct / New translation) -->
        <div class="form-group replace-group">
          <label class="form-label">
            Olması Gereken Çeviri <span class="label-required">* (replace)</span>
          </label>
          <input
            v-model="replaceText"
            type="text"
            placeholder="Örn: yazı"
            class="form-input"
            :disabled="busy"
            @keydown.enter="handleSearch"
          />
        </div>
      </div>

      <!-- Controls Row: Options & Action Buttons -->
      <div class="panel-actions">
        <div class="options-group">
          <label class="checkbox-label" title="Türkçe İ/i ve I/ı harflerini tam doğrulamayla kontrol eder">
            <input
              v-model="caseSensitive"
              type="checkbox"
              :disabled="busy"
            />
            <span>Büyük/küçük harf duyarlı (kapalıyken İ ile i, I ile ı eşleşir)</span>
          </label>

          <div class="scope-group" style="display: flex; align-items: center; gap: 8px;">
            <label class="form-label" style="margin: 0; font-size: 12px; color: var(--text-dim);">Alan Kapsamı:</label>
            <select
              v-model="targetScope"
              class="form-select"
              style="padding: 4px 8px; font-size: 12px; height: 30px;"
              :disabled="busy"
            >
              <option value="all">Tekil ve çoğul (ikisi de)</option>
              <option value="singular">Yalnızca tekil</option>
              <option value="plural">Yalnızca çoğul</option>
            </select>
          </div>
        </div>

        <div class="buttons-group">
          <button
            class="btn btn-secondary"
            :disabled="busy"
            @click="handleReset"
          >
            Temizle
          </button>
          <button
            class="btn btn-primary search-btn"
            :disabled="busy || !findText.trim()"
            @click="handleSearch"
          >
            <span v-if="searching" class="spinner"></span>
            <span v-else>🔍 Bul & Önizle</span>
          </button>
        </div>
      </div>
    </div>

    <!-- Progress while a replace runs -->
    <div v-if="replacing" class="progress-card" data-testid="replace-progress">
      <div class="progress-head">
        <b data-testid="replace-progress-count">{{ progress ? progress.done : 0 }} / {{ progress ? progress.total : 0 }}</b>
        <span class="text-dim">
          {{ progress ? progress.remaining : 0 }} kayıt kaldı
        </span>
      </div>
      <progress
        class="progress-bar"
        :value="progress ? progress.done : 0"
        :max="progress && progress.total > 0 ? progress.total : 1"
      ></progress>
      <div v-if="progress && progress.currentProject" class="progress-current">
        <span>Proje: <b>{{ progress.currentProject }}</b></span>
        <span class="progress-entry">Kayıt: <span class="text-mono">{{ progress.currentEntry }}</span></span>
      </div>
      <div v-else class="progress-current text-dim">Başlatılıyor…</div>
      <ul v-if="progress && progress.projects.length > 0" class="progress-projects">
        <li v-for="p in progress.projects" :key="p.projectId">
          <span class="project-title" :title="p.name">{{ p.name }}</span>
          <span>{{ p.done }} / {{ p.total }}</span>
        </li>
      </ul>
    </div>

    <!-- Summary of the last finished replace -->
    <div v-else-if="lastResult" class="summary-card" data-testid="replace-summary">
      <b>Son değiştirme:</b>
      {{ lastResult.changed }} kayıt değiştirildi,
      {{ lastResult.skipped }} kayıt önizlemeden sonra değiştiği için atlandı,
      {{ lastResult.blocked }} kayıt kalite kontrolüne takıldı<template v-if="lastResult.cleared > 0">,
      {{ lastResult.cleared }} kayıt boşaldığı için çevrilmemiş duruma döndü</template>.
    </div>

    <!-- Step 2: Results & Bulk Execution Area -->
    <div class="results-container">
      <!-- Toolbar above results table -->
      <div v-if="hasSearched && matches.length > 0" class="results-toolbar">
        <div class="results-summary">
          <span>Seçili: <b>{{ selectedCount.toLocaleString('tr') }}</b> / {{ totalCount.toLocaleString('tr') }}</span>
          <span v-if="truncated" class="text-dim">
            (İlk {{ matches.length }} sonuç gösteriliyor)
          </span>
          <button
            v-if="truncated && isAllSelected && !allMatching"
            class="btn btn-secondary action-btn"
            data-testid="select-all-matching"
            :disabled="busy"
            @click="selectAllMatching"
          >
            Eşleşen {{ totalCount.toLocaleString('tr') }} satırın tümünü seç
          </button>
          <button
            v-if="allMatching"
            class="btn btn-secondary action-btn"
            :disabled="busy"
            @click="clearSelection"
          >
            Seçimi temizle
          </button>
        </div>

        <div class="bulk-actions">
          <button
            class="btn btn-secondary action-btn"
            :disabled="busy || selectedCount === 0"
            @click="handleReplaceSelected"
          >
            <span v-if="replacing" class="spinner"></span>
            <span v-else>Seçilenleri Değiştir ({{ selectedCount.toLocaleString('tr') }})</span>
          </button>

          <button
            class="btn btn-primary action-btn replace-all-btn"
            :disabled="busy || totalCount === 0"
            @click="handleReplaceAll"
          >
            <span v-if="replacing" class="spinner"></span>
            <span v-else>Tümünü Değiştir ({{ totalCount.toLocaleString('tr') }})</span>
          </button>
        </div>
      </div>

      <!-- Results Table View -->
      <div v-if="hasSearched && matches.length > 0" class="table-card">
        <table class="replace-table">
          <thead>
            <tr>
              <th style="width: 40px; text-align: center;">
                <input
                  type="checkbox"
                  :checked="isAllSelected || allMatching"
                  :indeterminate="isIndeterminate && !allMatching"
                  :disabled="busy"
                  @change="toggleSelectAll"
                />
              </th>
              <th v-if="!fixed" style="width: 170px;">Proje</th>
              <th style="width: 28%;">Kaynak Metin</th>
              <th style="width: 32%;">Mevcut Çeviri</th>
              <th>Yeni Çeviri Önizlemesi</th>
              <th style="width: 90px; text-align: center;">Durum</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="m in matches"
              :key="m.id"
              :class="{ selected: allMatching || selectedIds.has(m.id) }"
              @click="toggleSelect(m.id)"
            >
              <td style="text-align: center;" @click.stop>
                <input
                  type="checkbox"
                  :checked="allMatching || selectedIds.has(m.id)"
                  :disabled="busy"
                  @change="toggleSelect(m.id)"
                />
              </td>
              <td v-if="!fixed" class="col-project">
                <div class="project-title" :title="m.projectName">{{ m.projectName }}</div>
                <div class="project-slug">{{ m.projectSlug }}</div>
              </td>
              <td class="col-source">
                <div class="text-mono">{{ m.msgid }}</div>
                <div v-if="m.msgidPlural" class="text-mono plural-sub">
                  <span class="plural-badge">Çoğul:</span> {{ m.msgidPlural }}
                </div>
              </td>
              <td class="col-current">
                <div v-html="highlightFind(m.msgstr)"></div>
                <div
                  v-if="m.msgstrPlural"
                  class="plural-sub"
                >
                  <span class="plural-badge">Çoğul:</span>
                  <span v-html="highlightFind(m.msgstrPlural)"></span>
                </div>
              </td>
              <td class="col-proposed">
                <div>
                  <span v-if="m.proposedMsgstr !== m.msgstr" v-html="highlightReplace(m.proposedMsgstr)"></span>
                  <span v-else class="text-unchanged">{{ m.msgstr }} <span class="badge-unchanged">(Aynı)</span></span>
                </div>
                <div
                  v-if="m.proposedMsgstrPlural"
                  class="plural-sub"
                >
                  <span class="plural-badge">Çoğul:</span>
                  <span
                    v-if="m.proposedMsgstrPlural !== m.msgstrPlural"
                    v-html="highlightReplace(m.proposedMsgstrPlural)"
                  ></span>
                  <span v-else class="text-unchanged">{{ m.msgstrPlural }} <span class="badge-unchanged">(Aynı)</span></span>
                </div>
              </td>
              <td style="text-align: center;">
                <span class="status-badge" :class="'status-' + m.state">
                  {{ stateLabel(m.state) }}
                </span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Empty State: Has searched but 0 results -->
      <div v-else-if="hasSearched && matches.length === 0" class="empty-state">
        <div class="empty-icon">🔍</div>
        <div class="empty-title">Eşleşen Çeviri Kaydı Bulunamadı</div>
        <div class="empty-desc">
          Girilen arama kriterlerine uygun herhangi bir çeviri dizgesi bulunamadı.
          Büyük/küçük harf duyarlılığını veya kaynak metin filtresini esnetmeyi deneyebilirsiniz.
        </div>
      </div>

      <!-- Welcome State: Not searched yet -->
      <div v-else class="welcome-state">
        <div class="welcome-box">
          <div class="welcome-icon">⚡</div>
          <h2 class="welcome-title">İki Adımlı Güvenli Toplu Değiştirme</h2>
          <div class="welcome-steps">
            <div class="step-item">
              <span class="step-num">1</span>
              <div>
                <strong>Arayın & Önizleyin:</strong> Kaynak filtreyi veya aranan çeviri ifadesini girip "Bul & Önizle" butonuna tıklayın.
              </div>
            </div>
            <div class="step-item">
              <span class="step-num">2</span>
              <div>
                <strong>Güvenle Değiştirin:</strong> İncelediğiniz sonuçlardan yalnızca seçtiklerinizi veya tüm projelerdeki eşleşmeleri tek tıkla güncelleyin.
              </div>
            </div>
          </div>
          <p class="welcome-note">
            💡 Yapılan tüm değişiklikler otomatik olarak kalite kontrolünden geçirilir ve <strong>inceleme (review)</strong> durumuna alınır.
          </p>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.multi-replace-screen {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  padding: 24px 32px;
  background: var(--bg-workspace);
}

.multi-replace-screen.embedded {
  height: auto;
  min-height: 0;
  padding: 8px 12px;
}

.multi-replace-screen.embedded .screen-header {
  margin-bottom: 8px;
}

.multi-replace-screen.embedded .header-title {
  font-size: 15px;
}

.multi-replace-screen.embedded .search-panel {
  padding: 10px 12px;
  margin-bottom: 8px;
}

.multi-replace-screen.embedded .form-grid {
  grid-template-columns: 1fr 1fr 1fr;
  gap: 10px;
  margin-bottom: 10px;
}

.scope-radios {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.project-picker {
  max-height: 140px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 4px 6px;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  background: var(--bg-surface-elevated);
}

.progress-card,
.summary-card {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 12px 16px;
  margin-bottom: 12px;
  font-size: 13px;
  color: var(--text-default);
}

.progress-head {
  display: flex;
  justify-content: space-between;
  margin-bottom: 6px;
}

.progress-bar {
  width: 100%;
  height: 10px;
}

.progress-current {
  display: flex;
  gap: 16px;
  margin-top: 8px;
  min-width: 0;
}

.progress-entry {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.progress-projects {
  list-style: none;
  margin: 8px 0 0;
  padding: 0;
  max-height: 120px;
  overflow: auto;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12px;
}

.progress-projects li {
  display: flex;
  justify-content: space-between;
  gap: 12px;
}

.screen-header {
  margin-bottom: 20px;
}

.header-title {
  font-size: 20px;
  font-weight: 700;
  color: var(--text-heading);
  margin: 0 0 4px 0;
  display: flex;
  align-items: center;
  gap: 12px;
}

.badge-counter {
  font-size: 13px;
  font-weight: 500;
  color: var(--accent-cyan, #06b6d4);
  background: var(--bg-surface-elevated);
  padding: 2px 10px;
  border-radius: 12px;
  border: 1px solid var(--border-subtle);
}

.header-subtitle {
  font-size: 13px;
  color: var(--text-dim);
  margin: 0;
}

/* Search Panel */
.search-panel {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 16px 20px;
  margin-bottom: 16px;
  box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
}

.form-grid {
  display: grid;
  grid-template-columns: 220px 1.2fr 1.2fr 1.2fr;
  gap: 16px;
  margin-bottom: 16px;
}

.form-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.form-label {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-heading);
}

.label-hint {
  font-size: 11px;
  font-weight: 400;
  color: var(--text-dim);
}

.label-required {
  font-size: 11px;
  font-weight: 600;
  color: var(--accent-amber, #f59e0b);
}

.form-select,
.form-input {
  padding: 8px 12px;
  font-size: 13px;
  background: var(--bg-surface-elevated);
  border: 1px solid var(--border-default);
  border-radius: 6px;
  color: var(--text-default);
  outline: none;
  transition: border-color 0.15s ease;
}

.form-select:focus,
.form-input:focus {
  border-color: var(--accent-blue, #3b82f6);
}

.panel-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  border-top: 1px solid var(--border-subtle);
  padding-top: 12px;
}

.options-group {
  display: flex;
  align-items: center;
  gap: 16px;
}

.checkbox-label {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 13px;
  color: var(--text-default);
  cursor: pointer;
}

.buttons-group {
  display: flex;
  gap: 10px;
}

.search-btn {
  font-weight: 600;
  padding: 8px 20px;
}

/* Results Section */
.results-container {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.results-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-bottom: none;
  border-radius: 8px 8px 0 0;
}

.results-summary {
  font-size: 13px;
  color: var(--text-default);
  display: flex;
  align-items: center;
  gap: 8px;
}

.bulk-actions {
  display: flex;
  gap: 10px;
}

.action-btn {
  padding: 6px 14px;
  font-size: 12px;
  font-weight: 600;
}

.replace-all-btn {
  background: var(--accent-emerald, #10b981);
  border-color: var(--accent-emerald, #10b981);
  color: #fff;
}

.replace-all-btn:hover:not(:disabled) {
  filter: brightness(1.1);
}

/* Table */
.table-card {
  flex: 1;
  min-height: 0;
  overflow: auto;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 0 0 8px 8px;
}

.replace-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
  text-align: left;
}

.replace-table thead {
  position: sticky;
  top: 0;
  background: var(--bg-surface-elevated);
  z-index: 2;
  border-bottom: 2px solid var(--border-default);
}

.replace-table th {
  padding: 10px 12px;
  font-size: 12px;
  font-weight: 600;
  color: var(--text-dim);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.replace-table td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-subtle);
  color: var(--text-default);
  vertical-align: top;
}

.replace-table tr:hover {
  background: var(--bg-surface-elevated);
  cursor: pointer;
}

.replace-table tr.selected {
  background: rgba(59, 130, 246, 0.08);
}

.col-project {
  line-height: 1.3;
}

.project-title {
  font-weight: 600;
  color: var(--text-heading);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 160px;
}

.project-slug {
  font-size: 11px;
  color: var(--text-dim);
  font-family: monospace;
}

.text-mono {
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 12px;
  line-height: 1.4;
  word-break: break-word;
}

.plural-sub {
  margin-top: 4px;
  font-size: 11px;
  color: var(--text-dim);
  display: flex;
  align-items: center;
  gap: 6px;
}

.plural-badge {
  font-size: 10px;
  font-weight: 700;
  text-transform: uppercase;
  padding: 1px 4px;
  border-radius: 3px;
  background: rgba(168, 85, 247, 0.15);
  color: #c084fc;
}

.text-unchanged {
  color: var(--text-dim);
}

.badge-unchanged {
  font-size: 10px;
  opacity: 0.7;
  font-style: italic;
}

/* Highlighting in Table */
:deep(.highlight-find) {
  background: rgba(239, 68, 68, 0.25);
  color: #fca5a5;
  border-radius: 3px;
  padding: 1px 3px;
  font-weight: 600;
}

:deep(.highlight-replace) {
  background: rgba(16, 185, 129, 0.25);
  color: #6ee7b7;
  border-radius: 3px;
  padding: 1px 3px;
  font-weight: 600;
}

.status-badge {
  display: inline-block;
  padding: 2px 6px;
  border-radius: 4px;
  font-size: 11px;
  font-weight: 600;
  text-transform: uppercase;
}

.status-review {
  background: rgba(245, 158, 11, 0.15);
  color: #fbbf24;
}

.status-ok {
  background: rgba(16, 185, 129, 0.15);
  color: #34d399;
}

.status-untranslated {
  background: rgba(156, 163, 175, 0.15);
  color: #9ca3af;
}

/* States */
.empty-state,
.welcome-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  flex: 1;
  padding: 40px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  text-align: center;
}

.empty-icon {
  font-size: 42px;
  margin-bottom: 12px;
  opacity: 0.6;
}

.empty-title {
  font-size: 16px;
  font-weight: 700;
  color: var(--text-heading);
  margin-bottom: 8px;
}

.empty-desc {
  font-size: 13px;
  color: var(--text-dim);
  max-width: 480px;
  line-height: 1.5;
}

.welcome-box {
  max-width: 520px;
}

.welcome-icon {
  font-size: 36px;
  margin-bottom: 12px;
}

.welcome-title {
  font-size: 18px;
  font-weight: 700;
  color: var(--text-heading);
  margin: 0 0 16px 0;
}

.welcome-steps {
  display: flex;
  flex-direction: column;
  gap: 12px;
  text-align: left;
  background: var(--bg-surface-elevated);
  padding: 16px 20px;
  border-radius: 8px;
  border: 1px solid var(--border-subtle);
  margin-bottom: 16px;
}

.step-item {
  display: flex;
  gap: 12px;
  font-size: 13px;
  color: var(--text-default);
  line-height: 1.4;
}

.step-num {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  background: var(--accent-blue, #3b82f6);
  color: #fff;
  border-radius: 50%;
  font-size: 11px;
  font-weight: 700;
  flex-shrink: 0;
}

.welcome-note {
  font-size: 12px;
  color: var(--text-dim);
  margin: 0;
}

.spinner {
  display: inline-block;
  width: 14px;
  height: 14px;
  border: 2px solid rgba(255, 255, 255, 0.3);
  border-top-color: #fff;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to {
    transform: rotate(360deg);
  }
}
</style>

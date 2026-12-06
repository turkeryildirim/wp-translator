<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  fetchPolyglotsRequests,
  savePolyglotsNote,
  scanPolyglotsRequests,
  type PolyglotsRequest,
  type PolyglotsStatus,
} from './api.ts';
import { notify } from './notify.ts';

type StatusFilter = 'all' | PolyglotsStatus;

const NOTE_PLACEHOLDER = `I have reviewed your translations. I have granted you PTE rights.
As the #tr_TR translation team, we follow certain guidelines for carrying out translations, making corrections, getting help, etc. We expect the same from our new contributors.

Please join our local slack and the #ceviri channel so we can meet, guide you to improve your translations, and keep in touch.

Cheers!`;

const loading = ref(false);
const scanning = ref(false);
const entries = ref<PolyglotsRequest[]>([]);
const lastScanAt = ref<string | null>(null);
const filter = ref<StatusFilter>('all');
const selectedEntry = ref<PolyglotsRequest | null>(null);
const modalEl = ref<HTMLElement | null>(null);
const noteText = ref('');
const savedNote = ref('');
const savingNote = ref(false);
let noteVersion = 0;

const noteDirty = computed(() => noteText.value !== savedNote.value);

const openCount = computed(() => entries.value.filter((e) => e.status === 'open').length);
const resolvedCount = computed(() => entries.value.filter((e) => e.status === 'resolved').length);

const filteredEntries = computed(() => {
  if (filter.value === 'all') return entries.value;
  return entries.value.filter((e) => e.status === filter.value);
});

interface TextPart {
  text: string;
  href?: string;
}

function linkifyText(raw: string): TextPart[] {
  if (!raw) return [];
  const parts: TextPart[] = [];
  const urlPattern = /https:\/\/[^\s<>()]+/g;
  let lastIndex = 0;
  for (const match of raw.matchAll(urlPattern)) {
    const start = match.index ?? 0;
    let url = match[0]!;
    let trailing = '';
    while (/[.,;:!?)]$/.test(url)) {
      trailing = url.slice(-1) + trailing;
      url = url.slice(0, -1);
    }
    if (start > lastIndex) parts.push({ text: raw.slice(lastIndex, start) });
    parts.push({ text: url, href: url });
    if (trailing) parts.push({ text: trailing });
    lastIndex = start + match[0]!.length;
  }
  if (lastIndex < raw.length) parts.push({ text: raw.slice(lastIndex) });
  return parts;
}

const contentParts = computed(() =>
  linkifyText(selectedEntry.value?.contentText || 'İçerik bulunmuyor.'),
);

function formatDate(dateStr: string | null): string {
  if (!dateStr) return '—';
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return dateStr;
  return d.toLocaleString('tr-TR', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusLabel(status: PolyglotsStatus): string {
  return status === 'open' ? 'Açık (Bekliyor)' : 'Onaylandı (Kapanmış)';
}

function syncNoteFromServer(note: string): void {
  const wasDirty = noteDirty.value;
  savedNote.value = note;
  if (!wasDirty) noteText.value = note;
}

async function loadFromDb(): Promise<void> {
  loading.value = true;
  const version = noteVersion;
  try {
    const res = await fetchPolyglotsRequests();
    entries.value = res.entries;
    lastScanAt.value = res.lastScanAt;
    if (version === noteVersion && !savingNote.value) syncNoteFromServer(res.note);
  } catch {
    // Error toast is already surfaced by `api.ts`.
  } finally {
    loading.value = false;
  }
}

async function runScan(): Promise<void> {
  if (scanning.value) return;
  scanning.value = true;
  const version = noteVersion;
  try {
    const res = await scanPolyglotsRequests();
    entries.value = res.entries;
    lastScanAt.value = res.lastScanAt;
    if (version === noteVersion && !savingNote.value) syncNoteFromServer(res.note);
  } catch {
    // Error toast is already surfaced by `api.ts`.
  } finally {
    scanning.value = false;
  }
}

async function saveNote(): Promise<void> {
  if (savingNote.value || !noteDirty.value) return;
  savingNote.value = true;
  noteVersion += 1;
  const submittedNote = noteText.value;
  try {
    const res = await savePolyglotsNote(submittedNote);
    savedNote.value = res.note;
    if (noteText.value === submittedNote) noteText.value = res.note;
  } catch {
    // Error toast is already surfaced by `api.ts`.
  } finally {
    noteVersion += 1;
    savingNote.value = false;
  }
}

async function copyNote(): Promise<void> {
  const text = noteText.value.trim();
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    notify('ok', 'Metin panoya kopyalandı');
  } catch {
    notify('error', 'Panoya kopyalanamadı');
  }
}

function onNoteKeydown(event: KeyboardEvent): void {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    void saveNote();
  }
}

function openDetail(entry: PolyglotsRequest): void {
  selectedEntry.value = entry;
}

function closeDetail(): void {
  selectedEntry.value = null;
}

function onWindowKey(event: KeyboardEvent): void {
  if (event.key === 'Escape' && selectedEntry.value) {
    event.preventDefault();
    closeDetail();
  }
}

watch(selectedEntry, async (entry) => {
  if (entry) {
    window.addEventListener('keydown', onWindowKey);
    await nextTick();
    modalEl.value?.focus();
  } else {
    window.removeEventListener('keydown', onWindowKey);
  }
});

onMounted(() => {
  void loadFromDb();
});

onUnmounted(() => {
  window.removeEventListener('keydown', onWindowKey);
});
</script>

<template>
  <div class="page-layout polyglots-page">
    <header class="page-header">
      <div>
        <h1 class="page-title" style="display: flex; align-items: center; gap: 10px;">
          <span>Polyglots İstekleri (tr_TR)</span>
          <span
            v-if="entries.length > 0"
            class="polyglots-count-chip"
            title="Yerel veritabanından son 1 aydaki en güncel en fazla 10 istek"
          >
            {{ entries.length }} kayıt · {{ openCount }} açık · {{ resolvedCount }} onaylı
          </span>
        </h1>
        <p class="page-desc">
          <code>make.wordpress.org/polyglots</code> üzerindeki <strong>tr_TR</strong> yetki ve inceleme istekleri
          (son 1 ay içindeki en güncel 10 kayıt). Yerel veritabanında saklanır; tarama yalnızca son tarama tarihinden
          bugüne olanları ve açık kayıtların durumunu kontrol eder.
        </p>
      </div>

      <div class="polyglots-header-actions">
        <span class="polyglots-last-scan">
          <template v-if="lastScanAt">Son tarama: {{ formatDate(lastScanAt) }}</template>
          <template v-else>Henüz tarama yapılmadı</template>
        </span>
        <button class="btn primary" :disabled="scanning" @click="runScan">
          <span v-if="scanning" class="inline-spinner" aria-hidden="true" />
          <span>{{ scanning ? 'Taranıyor…' : '↻ Tara / Güncelle' }}</span>
        </button>
      </div>
    </header>

    <div class="polyglots-toolbar">
      <div class="polyglots-tabs" role="tablist" aria-label="Durum filtresi">
        <button
          type="button"
          class="polyglots-tab"
          :class="{ active: filter === 'all' }"
          @click="filter = 'all'"
        >
          Tümü ({{ entries.length }})
        </button>
        <button
          type="button"
          class="polyglots-tab open"
          :class="{ active: filter === 'open' }"
          @click="filter = 'open'"
        >
          Açık / Onaylanmamış ({{ openCount }})
        </button>
        <button
          type="button"
          class="polyglots-tab resolved"
          :class="{ active: filter === 'resolved' }"
          @click="filter = 'resolved'"
        >
          Onaylanmış / Kapanmış ({{ resolvedCount }})
        </button>
      </div>
    </div>

    <div v-if="loading && entries.length === 0" class="polyglots-empty">
      Yerel kayıtlar yükleniyor…
    </div>

    <div v-else-if="entries.length === 0" class="polyglots-empty">
      <template v-if="!lastScanAt">
        Henüz tarama yapılmadı. Son 1 aydaki <strong>tr_TR</strong> isteklerini getirmek için
        <strong>Tara / Güncelle</strong> butonuna tıklayın.
      </template>
      <template v-else>
        Son 1 ay içinde <strong>tr_TR</strong> için bir istek bulunamadı.
      </template>
    </div>

    <div v-else-if="filteredEntries.length === 0" class="polyglots-empty">
      Seçilen durumda gösterilecek kayıt yok.
    </div>

    <div v-else class="data-table-container">
      <table class="data-table polyglots-table">
        <thead>
          <tr>
            <th style="width: 170px;">Girdi Tarihi</th>
            <th style="width: 190px;">Durum</th>
            <th>Başlık</th>
            <th style="width: 84px; text-align: right;">Bağlantı</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="entry in filteredEntries"
            :key="entry.wpPostId"
            class="polyglots-row"
            :class="entry.status === 'open' ? 'is-open' : 'is-resolved'"
            @click="openDetail(entry)"
          >
            <td class="polyglots-date" :title="entry.publishedAt">
              {{ formatDate(entry.publishedAt) }}
            </td>
            <td>
              <span class="status-pill" :class="entry.status === 'open' ? 'waiting' : 'ok'">
                {{ statusLabel(entry.status) }}
              </span>
            </td>
            <td>
              <div class="polyglots-title">{{ entry.title }}</div>
              <div v-if="entry.author" class="polyglots-meta">@{{ entry.author }}</div>
            </td>
            <td style="text-align: right;">
              <a
                :href="entry.url"
                target="_blank"
                rel="noopener noreferrer"
                class="btn polyglots-ext-link"
                title="make.wordpress.org üzerinde aç"
                @click.stop
              >
                Aç ↗
              </a>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <section class="polyglots-note-card" aria-label="Hazır Yanıt ve Not Alanı">
      <div class="polyglots-note-header">
        <div>
          <h2 class="polyglots-note-title">
            Hazır Yanıt / Not Metni
            <span v-if="noteDirty" class="polyglots-note-dirty">Kaydedilmedi</span>
          </h2>
          <p class="polyglots-note-desc">
            Polyglots isteklerine yanıt verirken kullanacağınız standart metinleri burada saklayabilirsiniz.
          </p>
        </div>
        <div class="polyglots-note-actions">
          <button
            type="button"
            class="btn"
            :disabled="!noteText.trim()"
            @click="copyNote"
          >
            Panoya Kopyala
          </button>
          <button
            type="button"
            class="btn primary"
            :disabled="savingNote || !noteDirty"
            @click="saveNote"
          >
            {{ savingNote ? 'Kaydediliyor…' : 'Kaydet' }}
          </button>
        </div>
      </div>

      <textarea
        v-model="noteText"
        class="polyglots-note-textarea"
        rows="7"
        :placeholder="NOTE_PLACEHOLDER"
        aria-label="Hazır yanıt metni"
        @keydown="onNoteKeydown"
      />
    </section>

    <div
      v-if="selectedEntry"
      class="backdrop"
      role="dialog"
      aria-modal="true"
      :aria-label="selectedEntry.title"
      @click.self="closeDetail"
    >
      <div ref="modalEl" class="modal polyglots-modal" tabindex="-1">
        <div class="polyglots-modal-header">
          <div style="min-width: 0;">
            <div style="margin-bottom: 8px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
              <span class="status-pill" :class="selectedEntry.status === 'open' ? 'waiting' : 'ok'">
                {{ statusLabel(selectedEntry.status) }}
              </span>
              <span class="polyglots-meta">Tarih: {{ formatDate(selectedEntry.publishedAt) }}</span>
              <span v-if="selectedEntry.author" class="polyglots-meta">· @{{ selectedEntry.author }}</span>
            </div>
            <h3>{{ selectedEntry.title }}</h3>
          </div>
          <button type="button" class="btn" aria-label="Kapat" @click="closeDetail">✕</button>
        </div>

        <div class="polyglots-modal-body">
          <template v-for="(part, idx) in contentParts" :key="idx">
            <a
              v-if="part.href"
              :href="part.href"
              target="_blank"
              rel="noopener noreferrer"
              class="polyglots-content-link"
            >
              {{ part.text }}
            </a>
            <template v-else>{{ part.text }}</template>
          </template>
        </div>

        <div class="polyglots-modal-footer">
          <a
            :href="selectedEntry.url"
            target="_blank"
            rel="noopener noreferrer"
            class="btn primary"
          >
            make.wordpress.org'da Aç ↗
          </a>
          <button type="button" class="btn" @click="closeDetail">Kapat</button>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.polyglots-count-chip {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-muted);
  background: var(--bg-elevated);
  border: 1px solid var(--border-default);
  border-radius: 12px;
  padding: 2px 10px;
}

.polyglots-header-actions {
  display: flex;
  align-items: center;
  gap: 12px;
  flex-shrink: 0;
}

.polyglots-last-scan {
  font-size: 12px;
  color: var(--text-muted);
}

.polyglots-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

.polyglots-tabs {
  display: inline-flex;
  gap: 4px;
  padding: 3px;
  border-radius: 6px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
}

.polyglots-tab {
  padding: 5px 12px;
  font-size: 12px;
  font-weight: 500;
  border: none;
  border-radius: 4px;
  background: transparent;
  color: var(--text-muted);
  cursor: pointer;
}

.polyglots-tab.active {
  background: var(--bg-elevated);
  color: #fff;
}

.polyglots-tab.open.active {
  color: #fbbf24;
}

.polyglots-tab.resolved.active {
  color: #34d399;
}

.polyglots-empty {
  padding: 36px 24px;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
}

.polyglots-row.is-open {
  background: rgba(243, 156, 18, 0.05);
  box-shadow: inset 3px 0 0 #fbbf24;
}

.polyglots-row.is-open:hover {
  background: rgba(243, 156, 18, 0.1);
}

.polyglots-row.is-resolved {
  box-shadow: inset 3px 0 0 rgba(52, 211, 153, 0.35);
  opacity: 0.78;
}

.polyglots-row.is-resolved:hover {
  opacity: 1;
}

.polyglots-date {
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: var(--text-muted);
}

.polyglots-title {
  font-weight: 600;
  color: var(--text-main);
}

.polyglots-row.is-open .polyglots-title {
  color: #fff;
}

.polyglots-meta {
  font-size: 12px;
  color: var(--text-muted);
}

.polyglots-ext-link {
  text-decoration: none;
  padding: 3px 8px;
  font-size: 11px;
}

.polyglots-modal {
  width: min(680px, 100%);
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  outline: none;
}

.polyglots-modal-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  border-bottom: 1px solid var(--border-subtle);
  padding-bottom: 10px;
}

.polyglots-modal-body {
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-main);
  background: var(--bg-base);
  border: 1px solid var(--border-subtle);
  border-radius: 6px;
  padding: 14px 16px;
  max-height: 52vh;
  overflow: auto;
}

.polyglots-content-link {
  color: #60a5fa;
  text-decoration: underline;
}

.polyglots-modal-footer {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  padding-top: 4px;
}

.polyglots-note-card {
  margin-top: 20px;
  padding: 16px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: var(--radius-md);
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.polyglots-note-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.polyglots-note-title {
  margin: 0;
  font-size: 14px;
  font-weight: 600;
  color: #fff;
  display: flex;
  align-items: center;
  gap: 8px;
}

.polyglots-note-dirty {
  font-size: 11px;
  font-weight: 600;
  color: #fbbf24;
  background: rgba(243, 156, 18, 0.14);
  border: 1px solid rgba(243, 156, 18, 0.35);
  border-radius: 10px;
  padding: 1px 8px;
}

.polyglots-note-desc {
  margin: 4px 0 0;
  font-size: 12px;
  color: var(--text-muted);
}

.polyglots-note-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.polyglots-note-textarea {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 140px;
  padding: 12px 14px;
  font-family: inherit;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-main);
  background: var(--bg-base);
  border: 1px solid var(--border-default);
  border-radius: 6px;
}

.polyglots-note-textarea:focus {
  outline: none;
  border-color: var(--accent-warm);
}
</style>

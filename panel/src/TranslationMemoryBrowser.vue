<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  copyMemoryToTerms,
  enabledAgents,
  entryDetail,
  glossaryFilter,
  listTags,
  searchGlossary,
  setEntriesIgnored,
  type AiAgent,
  type EntrySource,
  type GlossaryEntry,
  type GlossaryTarget,
  type Tag,
} from './api.ts';
import Pager from './Pager.vue';
import Legend from './Legend.vue';
import Reveal from './Reveal.vue';
import { POS_OPTIONS, formatPos } from './pos.ts';
import { useRowSelection } from './selection.ts';

const PAGE = 100;

/** "Terim Bankası": the read-only store built from trusted projects (rows with no part of speech). */
const rows = ref<GlossaryEntry[]>([]);
const total = ref(0);
const tags = ref<Tag[]>([]);
const search = ref('');
const tagId = ref('');
const contested = ref(false);
const caseSensitive = ref(false);
const scope = ref<'' | 'source' | 'translation'>('');
const ignoredFilter = ref<'' | 'active' | 'ignored'>('');
const revealSpaces = ref(true);
const page = ref(0);
const loading = ref(false);

const selection = useRowSelection(rows, total);

/** '' | 'auto' (rule-based guess) | 'ai' (the chosen tool decides) | a part of speech. */
const bulkPos = ref('auto');
const singlePos = ref('auto');
const copying = ref(false);
const working = ref(false);

const agents = ref<AiAgent[]>([]);
const aiEngine = ref('');
/** With exactly one enabled tool it is used as is; with several the owner picks one. */
const aiAvailable = computed(() => agents.value.length > 0);
const aiNeedsPicker = computed(() => agents.value.length > 1);
const aiAgent = computed(() => agents.value.find((agent) => agent.id === aiEngine.value) ?? agents.value[0]);

const selected = ref<GlossaryEntry | null>(null);
const vouchers = ref<EntrySource[]>([]);
const contexts = ref<string[]>([]);
const notice = ref('');

/**
 * Which request is the current one, so a reply arriving after a newer request
 * cannot paint an older page over it.
 */
let ticket = 0;

/**
 * The filter the listed rows were loaded with. Whole-filter bulk actions use this
 * snapshot, never the live inputs, so typing a new search without applying it
 * cannot change which rows an action touches.
 */
const applied = ref<Record<string, string>>({ kind: 'memory' });

/** The live inputs as listing parameters, without paging. */
function filterParams(): Record<string, string> {
  const params: Record<string, string> = { kind: 'memory' };
  if (search.value.trim()) params.q = search.value.trim();
  if (tagId.value) params.tag = tagId.value;
  if (contested.value) params.contested = '1';
  if (caseSensitive.value) params.case = '1';
  if (scope.value) params.in = scope.value;
  if (ignoredFilter.value === 'active') params.ignored = '0';
  if (ignoredFilter.value === 'ignored') params.ignored = '1';
  return params;
}

/** Table order: the source text by default, or the clicked column. Not part of the filter. */
const sortField = ref<'' | 'tag' | 'sources'>('');
const sortAsc = ref(true);

/** First click sorts (most sources first), the second reverses, the third returns to the source order. */
function toggleSort(field: 'tag' | 'sources'): void {
  if (loading.value) return;
  const first = field === 'tag';
  if (sortField.value !== field) {
    sortField.value = field;
    sortAsc.value = first;
  } else if (sortAsc.value === first) {
    sortAsc.value = !first;
  } else {
    sortField.value = '';
  }
  selection.clear();
  if (page.value === 0) void load();
  else page.value = 0;
}

async function load(): Promise<void> {
  const mine = (ticket += 1);
  loading.value = true;
  try {
    const result = await searchGlossary({
      ...applied.value,
      limit: String(PAGE),
      offset: String(page.value * PAGE),
      ...(sortField.value ? { sort: sortField.value, dir: sortAsc.value ? 'asc' : 'desc' } : {}),
    });
    if (mine !== ticket) return;
    // After the last rows of the last page are gone, step back instead of showing an empty list.
    const lastPage = Math.max(0, Math.ceil(result.total / PAGE) - 1);
    if (page.value > lastPage) {
      page.value = lastPage;
      return;
    }

    rows.value = result.rows;
    total.value = result.total;
    await nextTick();
  } catch (err) {
    notice.value = 'Arama başarısız: ' + String(err);
  } finally {
    if (mine === ticket) loading.value = false;
  }
}

/** Picked rows, or (after "Filtredeki N kaydın tümünü seç") the whole filter, resolved on the server. */
function target(): GlossaryTarget {
  return selection.whole.value
    ? { filter: glossaryFilter(applied.value) }
    : { ids: Array.from(selection.ids.value) };
}

function goTo(next: number): void {
  if (loading.value) return;
  selection.clear();
  page.value = next;
}

async function select(entry: GlossaryEntry): Promise<void> {
  selected.value = entry;
  singlePos.value = 'auto';
  notice.value = '';
  vouchers.value = [];
  contexts.value = [];
  const detail = await entryDetail(entry.id);
  // A slower answer for an entry the owner has already left must not show here.
  if (selected.value?.id !== entry.id) return;
  vouchers.value = detail.sources;
  contexts.value = detail.contexts;
}

function applyFilters(): void {
  applied.value = filterParams();
  selection.clear();
  page.value = 0;
  void load();
}

const aiOptions = () => (aiAgent.value ? { engine: aiAgent.value.id, model: aiAgent.value.model } : undefined);

function describeCopy(res: { added: number; skipped: number }): string {
  return `${res.added} kayıt Sözlük’e eklendi${
    res.skipped > 0 ? ` (${res.skipped} kayıt Sözlük’te zaten vardı, korunarak atlandı)` : ''
  }.`;
}

async function addToSozluk(what: GlossaryTarget, pos: string, label: string): Promise<boolean> {
  copying.value = true;
  try {
    const res = await copyMemoryToTerms(what, pos, pos === 'ai' ? aiOptions() : undefined);
    notice.value = `${label}${describeCopy(res)}`;
    return true;
  } catch (err) {
    // AI failure: the server wrote nothing and logged it under "glossary".
    notice.value = 'Sözlük’e ekleme başarısız: ' + String(err instanceof Error ? err.message : err);
    return false;
  } finally {
    copying.value = false;
  }
}

async function addSingleToSozluk(entry: GlossaryEntry, pos = 'auto'): Promise<void> {
  await addToSozluk({ ids: [entry.id] }, pos, `"${entry.sourceText}": `);
}

async function addBulkToSozluk(): Promise<void> {
  if (selection.count.value === 0) return;
  if (await addToSozluk(target(), bulkPos.value, '')) selection.clear();
}

async function setIgnored(what: GlossaryTarget, ignored: boolean): Promise<void> {
  working.value = true;
  try {
    const { changed } = await setEntriesIgnored(what, ignored);
    notice.value = `${changed.toLocaleString('tr')} kayıt ${ignored ? 'yok sayıldı' : 'yeniden etkinleştirildi'}.`;
    if (selected.value && 'ids' in what && what.ids.includes(selected.value.id)) {
      selected.value = { ...selected.value, ignored: ignored ? 1 : 0 };
    }
    await load();
  } catch (err) {
    notice.value = 'İşlem başarısız: ' + String(err instanceof Error ? err.message : err);
  } finally {
    working.value = false;
  }
}

async function ignoreBulk(ignored: boolean): Promise<void> {
  if (selection.count.value === 0) return;
  await setIgnored(target(), ignored);
  selection.clear();
}

onMounted(async () => {
  try {
    tags.value = await listTags();
  } catch {
    // The tag dropdown stays empty; the list itself still loads.
    tags.value = [];
  }
  try {
    agents.value = await enabledAgents();
    aiEngine.value = agents.value[0]?.id ?? '';
  } catch {
    agents.value = [];
  }
  await load();
});

watch(page, load);
</script>

<template>
  <div class="page-layout">
    <div class="page-header">
      <div>
        <h1 class="page-title">Terim Bankası</h1>
        <p class="page-desc">
          Güvenilir projelerden toplanan çeviri çiftleri. Bu liste salt okunurdur: kayıtlar silinmez ve düzenlenmez, ama “yok say” ile çeviride kullanılmaları kapatılabilir. Seçtiğiniz kayıtları tekli veya toplu olarak Sözlük’e ekleyebilirsiniz (mevcut kayıtların üzerine yazılmaz).
        </p>
      </div>
    </div>

    <!-- Filter & Search Deck -->
    <div class="filter-card">
      <div class="search-box" style="flex: 1.5;">
        <span class="search-icon">🔍</span>
        <input
          v-model="search"
          class="search-input"
          placeholder="Kaynak metin veya çeviride ara..."
          @keyup.enter="applyFilters"
        />
      </div>

      <select v-model="scope" class="btn" aria-label="Arama Alanı" @change="applyFilters">
        <option value="">Kaynak + Çeviri</option>
        <option value="source">Yalnızca Kaynak</option>
        <option value="translation">Yalnızca Çeviri</option>
      </select>

      <select v-model="tagId" class="btn" aria-label="Etiket" @change="applyFilters">
        <option value="">Tüm Etiketler</option>
        <option v-for="tag in tags" :key="tag.id" :value="String(tag.id)">
          {{ tag.name }} ({{ tag.memoryEntries.toLocaleString('tr') }})
        </option>
      </select>

      <select v-model="ignoredFilter" class="btn" aria-label="Yok sayma durumu" data-testid="ignored-filter" @change="applyFilters">
        <option value="">Tümü</option>
        <option value="active">Etkin</option>
        <option value="ignored">Yok sayılan</option>
      </select>

      <label class="filter-check" title="Kapalıyken büyük-küçük harf gözetilmez. Kaynakta I/İ/ı/i aynı sayılır; çeviride İ-i ve I-ı eşleşir">
        <input v-model="caseSensitive" type="checkbox" @change="applyFilters" />
        Harf duyarlı
      </label>

      <label class="filter-check" title="Aynı kaynak metnin güvenilir projelerde farklı çevrildiği kayıtlar">
        <input v-model="contested" type="checkbox" @change="applyFilters" />
        Çelişkili
      </label>

      <label class="filter-check" title="Boşluk ve satır sonu gibi görünmez karakterleri renklendirir">
        <input v-model="revealSpaces" type="checkbox" />
        Boşlukları Vurgula
      </label>

      <button class="btn primary" @click="applyFilters">Ara</button>
    </div>

    <!-- Bulk Actions Toolbar -->
    <div v-if="selection.count.value > 0" class="bulk-toolbar" data-testid="bulk-toolbar">
      <span class="bulk-count">{{ selection.count.value.toLocaleString('tr') }} kayıt seçildi</span>
      <button
        v-if="selection.offerWhole.value"
        class="btn link-btn"
        data-testid="select-whole-filter"
        @click="selection.selectWhole()"
      >
        Filtredeki {{ total.toLocaleString('tr') }} kaydın tümünü seç
      </button>
      <div style="display: flex; align-items: center; gap: 6px;">
        <span style="font-size: 11px; font-weight: 700; color: var(--text-muted); text-transform: uppercase;">Kelime Türü:</span>
        <select v-model="bulkPos" class="btn" style="padding: 4px 8px; font-size: 12px;" aria-label="Kelime türü">
          <option value="auto">Otomatik (kural tabanlı)</option>
          <option value="ai" :disabled="!aiAvailable">AI karar versin</option>
          <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
        </select>
        <select
          v-if="bulkPos === 'ai' && aiNeedsPicker"
          v-model="aiEngine"
          class="btn"
          style="padding: 4px 8px; font-size: 12px;"
          aria-label="AI aracı"
        >
          <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
        </select>
        <span v-if="!aiAvailable" class="muted" style="font-size: 11px;">AI seçeneği için Genel Ayarlar’dan bir araç etkinleştirin.</span>
      </div>
      <button class="btn primary" :disabled="copying" data-testid="bulk-add-sozluk" @click="addBulkToSozluk">
        {{ copying ? 'Ekleniyor…' : `📖 Sözlüğe Ekle (${selection.count.value.toLocaleString('tr')})` }}
      </button>
      <button class="btn" :disabled="working" data-testid="bulk-ignore" @click="ignoreBulk(true)">
        Yok say
      </button>
      <button class="btn" :disabled="working" data-testid="bulk-unignore" @click="ignoreBulk(false)">
        Yok saymayı kaldır
      </button>
      <button class="btn link-btn" style="margin-left: 8px;" @click="selection.clear()">
        Seçimi Temizle
      </button>
    </div>

    <!-- Pager & Legend -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
      <Pager :page="page" :total="total" :page-size="PAGE" :busy="loading" @go="goTo" />
      <Legend />
    </div>

    <p v-if="notice && !selected" class="notice-strip">{{ notice }}</p>

    <!-- Split: Data Table & Right Inspector -->
    <div class="glossary-split">
      <div class="data-table-container table-wrapper">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width: 38px; text-align: center;">
                <input
                  type="checkbox"
                  aria-label="Sayfadakilerin tümünü seç"
                  :checked="selection.allOnPage.value"
                  @change="selection.togglePage()"
                />
              </th>
              <th style="min-width: 170px;">İngilizce Kaynak</th>
              <th style="min-width: 170px;">Türkçe Karşılık</th>
              <th class="sortable" style="width: 110px;" data-testid="sort-tag" title="Etikete göre sırala" @click="toggleSort('tag')">
                Etiket {{ sortField === 'tag' ? (sortAsc ? '▲' : '▼') : '' }}
              </th>
              <th class="sortable" style="width: 150px;" data-testid="sort-sources" title="Güvenilir kaynak sayısına göre sırala" @click="toggleSort('sources')">
                Güvenilir Kaynak {{ sortField === 'sources' ? (sortAsc ? '▲' : '▼') : '' }}
              </th>
              <th style="text-align: center; width: 230px;">İşlemler</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="rows.length === 0">
              <td colspan="6" style="text-align: center; padding: 36px; color: var(--text-muted);">
                {{ loading ? 'Yükleniyor…' : 'Eşleşen Terim Bankası kaydı bulunamadı.' }}
              </td>
            </tr>
            <tr
              v-for="row in rows"
              :key="row.id"
              :class="{ active: selected?.id === row.id, 'is-ignored': row.ignored === 1 }"
              style="cursor: pointer;"
              @click="select(row)"
            >
              <td style="text-align: center;" @click.stop>
                <input
                  type="checkbox"
                  aria-label="Seç"
                  :checked="selection.isPicked(row.id)"
                  @change="selection.toggle(row.id)"
                />
              </td>
              <td>
                <div style="font-weight: 700; color: #fff;">
                  <Reveal v-if="revealSpaces" :value="row.sourceText" />
                  <span v-else>{{ row.sourceText }}</span>
                </div>
                <div v-if="row.sourcePlural" class="plural-row">
                  <span class="plural-badge">çoğul:</span>
                  <Reveal v-if="revealSpaces" :value="row.sourcePlural" />
                  <span v-else>{{ row.sourcePlural }}</span>
                </div>
              </td>
              <td>
                <div style="font-weight: 600; color: #34d399;">
                  <Reveal v-if="revealSpaces" :value="row.translation" />
                  <span v-else>{{ row.translation }}</span>
                </div>
                <div v-if="row.translationPlural" class="plural-row">
                  <span class="plural-badge">çoğul:</span>
                  <Reveal v-if="revealSpaces" :value="row.translationPlural" />
                  <span v-else>{{ row.translationPlural }}</span>
                </div>
              </td>
              <td>
                <span class="status-pill ok">{{ row.tag }}</span>
              </td>
              <td>
                <span class="origin-tag trusted" :title="`${row.sources} güvenilir kaynakta var`">
                  🔒 Güvenilir ({{ row.sources }})
                </span>
                <span v-if="row.readings > 1" class="origin-tag contested" style="margin-left: 4px;" title="Bu kaynak için başka çeviriler de mevcut">
                  ⚠️ {{ row.readings }} seçenek
                </span>
                <span v-if="row.ignored === 1" class="origin-tag ignored" style="margin-left: 4px;" data-testid="ignored-badge">
                  Yok sayılıyor
                </span>
              </td>
              <td style="text-align: center;" @click.stop>
                <div style="display: flex; gap: 4px; justify-content: center;">
                  <button
                    class="btn"
                    style="padding: 2px 8px; font-size: 11px;"
                    title="Detayları incele"
                    @click="select(row)"
                  >
                    Detay
                  </button>
                  <button
                    class="btn primary"
                    style="padding: 2px 8px; font-size: 11px;"
                    title="Bu kaydı Sözlük’e kopyalar (kelime türü kural tabanlı tahmin edilir; mevcutların üzerine yazılmaz)"
                    :disabled="copying"
                    @click="addSingleToSozluk(row, 'auto')"
                  >
                    Sözlüğe Ekle
                  </button>
                  <button
                    class="btn"
                    style="padding: 2px 8px; font-size: 11px;"
                    :title="row.ignored === 1 ? 'Çeviride yeniden kullanılsın' : 'Çeviride kullanılmasın (silinmez)'"
                    :disabled="working"
                    @click="setIgnored({ ids: [row.id] }, row.ignored !== 1)"
                  >
                    {{ row.ignored === 1 ? 'Etkinleştir' : 'Yok say' }}
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Right Detail Inspector (Read-Only) -->
      <aside v-if="selected" class="inspector-card" data-testid="inspector">
        <div class="inspector-header">
          <div>
            <div class="inspector-badge">
              <span class="status-pill memory-pill">Terim Bankası</span>
              <span class="status-pill ok" data-testid="inspector-tag">{{ selected.tag }}</span>
              <span class="origin-tag trusted">🔒 {{ selected.sources }} Kaynak</span>
              <span v-if="selected.ignored === 1" class="origin-tag ignored">Yok sayılıyor</span>
            </div>
            <h3 class="inspector-title">
              <Reveal v-if="revealSpaces" :value="selected.sourceText" />
              <span v-else>{{ selected.sourceText }}</span>
            </h3>
          </div>
          <button class="btn close-btn" title="Kapat" @click="selected = null">✕</button>
        </div>

        <!-- Turkish Translation View -->
        <div class="inspector-section" style="margin-top: 12px;">
          <div class="inspector-field-label">
            <span>{{ selected.sourcePlural ? 'Türkçe Çeviri (Tekil)' : 'Türkçe Karşılık' }}</span>
          </div>
          <div class="readonly-value">
            <Reveal v-if="revealSpaces" :value="selected.translation" />
            <span v-else>{{ selected.translation }}</span>
          </div>
        </div>

        <!-- Plural View if exists -->
        <div v-if="selected.sourcePlural" class="inspector-section">
          <div class="inspector-field-label">
            <span>Çoğul Kaynak: <b>{{ selected.sourcePlural }}</b></span>
          </div>
          <div class="inspector-field-label" style="margin-top: 6px;">
            <span>Türkçe Çeviri (Çoğul)</span>
          </div>
          <div class="readonly-value">
            <Reveal v-if="revealSpaces" :value="selected.translationPlural ?? ''" />
            <span v-else>{{ selected.translationPlural }}</span>
          </div>
        </div>

        <!-- Note if present -->
        <div v-if="selected.note" class="inspector-note-box">
          <span style="font-size: 10px; font-weight: 700; text-transform: uppercase; color: var(--text-subtle);">Açıklama / Not:</span>
          <p style="margin: 2px 0 0; font-size: 12px; color: var(--text-default);">{{ selected.note }}</p>
        </div>

        <!-- Sözlüğe Ekle Box -->
        <div class="add-to-glossary-box">
          <div style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #60a5fa; margin-bottom: 6px;">
            📖 Sözlüğe Ekle
          </div>
          <div style="display: flex; gap: 8px; align-items: center; margin-bottom: 8px;">
            <label style="font-size: 11px; color: var(--text-muted);">Kelime Türü:</label>
            <select v-model="singlePos" class="search-input" style="padding: 4px 8px; font-size: 12px; flex: 1;" aria-label="Kelime türü (tekli)">
              <option value="auto">Otomatik (kural tabanlı)</option>
              <option value="ai" :disabled="!aiAvailable">AI karar versin</option>
              <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
            </select>
          </div>
          <div v-if="singlePos === 'ai' && aiNeedsPicker" style="display: flex; gap: 8px; align-items: center; margin-bottom: 8px;">
            <label style="font-size: 11px; color: var(--text-muted);">AI aracı:</label>
            <select v-model="aiEngine" class="search-input" style="padding: 4px 8px; font-size: 12px; flex: 1;" aria-label="AI aracı (tekli)">
              <option v-for="agent in agents" :key="agent.id" :value="agent.id">{{ agent.name }}</option>
            </select>
          </div>
          <p v-if="!aiAvailable" class="muted" style="font-size: 11px; margin: 0 0 8px;">
            “AI karar versin” için Genel Ayarlar’dan bir AI aracı etkinleştirin.
          </p>
          <button
            class="btn primary"
            style="width: 100%; justify-content: center;"
            :disabled="copying"
            data-testid="single-add-sozluk"
            @click="addSingleToSozluk(selected, singlePos)"
          >
            {{ copying ? 'Ekleniyor…' : 'Bu Kaydı Sözlüğe Ekle' }}
          </button>
          <div style="font-size: 11px; color: var(--text-subtle); margin-top: 6px; line-height: 1.3;">
            * “Otomatik” bir kural tabanlı tahmindir, yapay zekâ değildir. Kelime türünü daha sonra Sözlük ekranından düzeltebilirsiniz. Var olan kayıtların üzerine yazılmaz.
          </div>
        </div>

        <p v-if="notice" class="notice-strip">{{ notice }}</p>

        <!-- Supporting Vouchers -->
        <div class="inspector-section" style="margin-top: 16px;">
          <h4 class="inspector-section-title">Bu kaydı içeren güvenilir projeler ({{ vouchers.length }})</h4>
          <ul v-if="vouchers.length > 0" class="vouchers-list" data-testid="vouchers">
            <li v-for="voucher in vouchers" :key="voucher.projectPath" class="voucher-item">
              <div style="font-weight: 600; color: #fff;">
                {{ voucher.rank }}. {{ voucher.label ?? voucher.projectPath }}
              </div>
              <div :class="{ differs: voucher.translation !== selected.translation }" style="font-size: 12px; color: #34d399;">
                {{ voucher.translation }}
              </div>
            </li>
          </ul>
          <p v-else class="muted" style="font-size: 12px; margin: 0;">Kaynak bilgisi yok.</p>
        </div>

        <!-- Contexts -->
        <div v-if="contexts.length > 0" class="inspector-section" style="margin-top: 16px;">
          <h4 class="inspector-section-title">Geçtiği Bağlamlar ({{ contexts.length }})</h4>
          <div class="contexts-wrap">
            <code v-for="ctx in contexts" :key="ctx" class="context-pill">{{ ctx }}</code>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<style scoped>
.page-layout {
  display: flex;
  flex-direction: column;
  gap: 12px;
  height: 100%;
}

.page-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 16px;
}

.page-title {
  margin: 0;
  font-size: 20px;
  font-weight: 700;
  color: #fff;
}

.page-desc {
  margin: 4px 0 0;
  font-size: 13px;
  color: var(--text-muted);
}

.filter-card {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  align-items: center;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 10px 12px;
}

.bulk-toolbar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  background: rgba(59, 130, 246, 0.08);
  border: 1px solid rgba(59, 130, 246, 0.3);
  border-radius: 6px;
  padding: 8px 14px;
}

.bulk-count {
  font-size: 13px;
  font-weight: 700;
  color: #60a5fa;
}

.search-box {
  display: flex;
  align-items: center;
  position: relative;
  min-width: 220px;
}

.search-icon {
  position: absolute;
  left: 10px;
  font-size: 13px;
  pointer-events: none;
  opacity: 0.6;
}

.search-input {
  width: 100%;
  background: var(--bg-canvas);
  border: 1px solid var(--border-default);
  color: var(--text-default);
  border-radius: 4px;
  padding: 6px 10px 6px 30px;
  font-size: 13px;
  font-family: inherit;
}

.search-input:focus {
  outline: none;
  border-color: #3b82f6;
}

.filter-check {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  color: var(--text-muted);
  cursor: pointer;
  user-select: none;
}

.glossary-split {
  display: flex;
  gap: 14px;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.table-wrapper {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  border: 1px solid var(--border-default);
  border-radius: 6px;
  background: var(--bg-surface);
}

.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 13px;
}

.data-table th {
  position: sticky;
  top: 0;
  background: var(--bg-surface-raised);
  border-bottom: 1px solid var(--border-default);
  padding: 8px 12px;
  text-align: left;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-muted);
  z-index: 1;
}

.data-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-subtle);
  vertical-align: middle;
}

.data-table tr:hover {
  background: rgba(255, 255, 255, 0.02);
}

.data-table tr.active {
  background: rgba(59, 130, 246, 0.08);
}

.plural-row {
  margin-top: 3px;
  font-size: 12px;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  gap: 4px;
}

.plural-badge {
  font-size: 10px;
  text-transform: uppercase;
  font-weight: 700;
  color: var(--text-subtle);
}

.row-note {
  font-size: 12px;
  color: var(--text-muted);
  white-space: pre-wrap;
  display: -webkit-box;
  -webkit-line-clamp: 2;
  line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.status-pill {
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 10px;
  background: var(--bg-surface-raised);
  color: var(--text-muted);
}

.status-pill.ok {
  background: rgba(16, 185, 129, 0.15);
  color: #34d399;
}

.status-pill.memory-pill {
  background: rgba(148, 163, 184, 0.15);
  color: #94a3b8;
}

.origin-tag {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 600;
}

.origin-tag.trusted {
  background: rgba(59, 130, 246, 0.15);
  color: #60a5fa;
}

.origin-tag.owner {
  background: rgba(245, 158, 11, 0.15);
  color: #fbbf24;
}

.origin-tag.ignored {
  background: rgba(148, 163, 184, 0.2);
  color: #cbd5e1;
}

tr.is-ignored td {
  opacity: 0.5;
}

tr.is-ignored td:last-child,
tr.is-ignored td:first-child {
  opacity: 1;
}

.origin-tag.contested {
  background: rgba(239, 68, 68, 0.15);
  color: #f87171;
}

.inspector-card {
  width: 380px;
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 6px;
  padding: 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.inspector-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}

.inspector-badge {
  display: flex;
  gap: 6px;
  margin-bottom: 6px;
}

.inspector-title {
  margin: 0;
  font-size: 16px;
  font-weight: 700;
  color: #fff;
  word-break: break-word;
}

.readonly-value {
  padding: 8px 10px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-default);
  border-radius: 4px;
  font-weight: 600;
  color: #34d399;
  font-size: 13px;
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-word;
}

.inspector-field-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-muted);
  margin-bottom: 4px;
}

.inspector-note-box {
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 8px 10px;
}

.add-to-glossary-box {
  background: rgba(59, 130, 246, 0.08);
  border: 1px solid rgba(59, 130, 246, 0.25);
  border-radius: 6px;
  padding: 12px;
}

.link-btn {
  background: none;
  border: none;
  color: #60a5fa;
  font-size: 11px;
  cursor: pointer;
  padding: 0;
}

.link-btn:hover {
  text-decoration: underline;
}

.inspector-section-title {
  margin: 0 0 6px;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-muted);
}

.vouchers-list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.voucher-item {
  padding: 6px 8px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  font-size: 12px;
}

.voucher-item .differs {
  color: #f87171 !important;
}

.contexts-wrap {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.context-pill {
  font-size: 11px;
  padding: 2px 6px;
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: 3px;
  color: var(--text-muted);
}

.notice-strip {
  margin: 0;
  padding: 8px 12px;
  background: rgba(59, 130, 246, 0.1);
  border: 1px solid rgba(59, 130, 246, 0.3);
  border-radius: 4px;
  color: #60a5fa;
  font-size: 13px;
}
</style>

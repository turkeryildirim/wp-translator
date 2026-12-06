<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch } from 'vue';
import {
  bulkDeleteEntries,
  createEntry,
  deleteEntry,
  glossaryFilter,
  searchGlossary,
  setEntriesPos,
  updateEntry,
  type GlossaryEntry,
  type GlossaryTarget,
  type Provenance,
} from './api.ts';
import Pager from './Pager.vue';
import Legend from './Legend.vue';
import Reveal from './Reveal.vue';
import { hasInvisible } from './invisible.ts';
import { useCaretTarget } from './insertAtCaret.ts';
import { POS_OPTIONS, formatPos } from './pos.ts';
import { useRowSelection } from './selection.ts';

const PAGE = 100;

/** "Sözlük": the owner's own glossary (rows with a part of speech). It does not use tags. */
const rows = ref<GlossaryEntry[]>([]);
const total = ref(0);
const search = ref('');
const posFilter = ref('');
const provenanceFilter = ref<'' | Provenance>('');
const caseSensitive = ref(false);
const scope = ref<'' | 'source' | 'translation'>('');
const revealSpaces = ref(true);
const page = ref(0);
const loading = ref(false);
const saving = ref(false);

const selection = useRowSelection(rows, total);
const bulkPos = ref('noun');
const working = ref(false);

const selected = ref<GlossaryEntry | null>(null);
const draftSource = ref('');
const draftSourcePlural = ref('');
const draft = ref('');
const draftPlural = ref('');
const draftPos = ref('');
const draftNote = ref('');
const notice = ref('');

/** Where a row came from ("menşe"), as the badge and the filter name it. */
const PROVENANCE_LABELS: Record<Provenance, string> = {
  wporg: 'WP.org resmî sözlük',
  termbank: 'Terim Bankası’ndan',
  project: 'Projeden',
  manual: 'Elle eklendi',
};
const provenanceLabel = (value: Provenance | null): string => (value ? PROVENANCE_LABELS[value] : 'Bilinmiyor');

/** The form for adding an entry */
const adding = ref(false);
const fresh = ref({
  sourceText: '',
  sourcePlural: '',
  translation: '',
  translationPlural: '',
  pos: 'noun',
  note: '',
});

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
const applied = ref<Record<string, string>>({ kind: 'term' });

/** The live inputs as listing parameters, without paging. */
function filterParams(): Record<string, string> {
  const params: Record<string, string> = { kind: 'term' };
  if (search.value.trim()) params.q = search.value.trim();
  if (posFilter.value) params.pos = posFilter.value;
  if (provenanceFilter.value) params.provenance = provenanceFilter.value;
  if (caseSensitive.value) params.case = '1';
  if (scope.value) params.in = scope.value;
  return params;
}

async function load(): Promise<void> {
  const mine = (ticket += 1);
  loading.value = true;
  try {
    const result = await searchGlossary({
      ...applied.value,
      limit: String(PAGE),
      offset: String(page.value * PAGE),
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

async function bulkDelete(): Promise<void> {
  const count = selection.count.value;
  if (count === 0) return;
  if (!confirm(`Seçilen ${count.toLocaleString('tr')} kayıt kalıcı olarak silinsin mi?`)) return;

  try {
    const { removed } = await bulkDeleteEntries(target());
    selected.value = null;
    selection.clear();
    await load();
    notice.value = `${removed.toLocaleString('tr')} kayıt silindi.`;
  } catch (err) {
    alert('Toplu silme başarısız: ' + String(err));
  }
}

async function bulkChangePos(): Promise<void> {
  const count = selection.count.value;
  if (count === 0) return;
  working.value = true;
  try {
    const { changed, skipped } = await setEntriesPos(target(), bulkPos.value);
    selected.value = null;
    selection.clear();
    await load();
    notice.value = `${changed.toLocaleString('tr')} kaydın kelime türü “${formatPos(bulkPos.value)}” yapıldı${
      skipped > 0 ? ` (${skipped.toLocaleString('tr')} kayıt aynı kayıt zaten var olduğu için değişmedi)` : ''
    }.`;
  } catch (err) {
    notice.value = 'Kelime türü değiştirilemedi: ' + String(err instanceof Error ? err.message : err);
  } finally {
    working.value = false;
  }
}

function goTo(next: number): void {
  if (loading.value) return;
  selection.clear();
  page.value = next;
}

// A marker clicked in the source puts the character it stands for into the
// translation, at the caret of the field last used (singular when none was).
const caret = useCaretTarget<'one' | 'many'>('one');
const bindOne = caret.bind('one');
const bindMany = caret.bind('many');

function insertIntoTranslation(raw: string): void {
  if (!raw) return;
  void caret.insert(
    raw,
    (key) => (key === 'one' ? draft.value : draftPlural.value),
    (key, value) => {
      if (key === 'one') draft.value = value;
      else draftPlural.value = value;
    },
  );
}

function fillDrafts(entry: GlossaryEntry): void {
  caret.reset();
  draftSource.value = entry.sourceText;
  draftSourcePlural.value = entry.sourcePlural ?? '';
  draft.value = entry.translation;
  draftPlural.value = entry.translationPlural ?? '';
  draftPos.value = entry.pos ?? 'noun';
  draftNote.value = entry.note ?? '';
}

function select(entry: GlossaryEntry): void {
  adding.value = false;
  selected.value = entry;
  fillDrafts(entry);
  notice.value = '';
}

async function save(): Promise<void> {
  if (!selected.value || saving.value) return;
  if (Boolean(draftSourcePlural.value.trim()) !== Boolean(draftPlural.value.trim())) {
    notice.value = 'Hata: çoğul kaynak ile çoğul çeviri birlikte girilmeli.';
    return;
  }
  const entryId = selected.value.id;
  const submitted = {
    source: draftSource.value,
    sourcePlural: draftSourcePlural.value,
    translation: draft.value,
    translationPlural: draftPlural.value,
    pos: draftPos.value,
    note: draftNote.value,
  };
  saving.value = true;
  try {
    const { entry } = await updateEntry(
      entryId,
      submitted.translation,
      submitted.translationPlural.trim(),
      // '' reaches the server, which stores it as "no note"; `undefined` would
      // be left out of the request and the old note would stay.
      draftNote.value.trim(),
      submitted.pos.trim() || undefined,
      submitted.source,
      submitted.sourcePlural.trim(),
    );

    const index = rows.value.findIndex((row) => row.id === entry.id);
    if (index >= 0) rows.value[index] = entry;
    if (selected.value?.id === entryId) {
      selected.value = entry;
      const unchanged = draftSource.value === submitted.source &&
        draftSourcePlural.value === submitted.sourcePlural &&
        draft.value === submitted.translation &&
        draftPlural.value === submitted.translationPlural &&
        draftPos.value === submitted.pos &&
        draftNote.value === submitted.note;
      if (unchanged) fillDrafts(entry);
      notice.value = unchanged ? 'Kaydedildi.' : 'Kaydedildi. Yeni değişiklikler henüz kaydedilmedi.';
    }
  } catch (err) {
    if (selected.value?.id === entryId) {
      notice.value = 'Hata: ' + String(err instanceof Error ? err.message : err);
    }
  } finally {
    saving.value = false;
  }
}

function applyFilters(): void {
  applied.value = filterParams();
  selection.clear();
  page.value = 0;
  void load();
}

function openForm(): void {
  selected.value = null;
  notice.value = '';
  fresh.value = {
    sourceText: '',
    sourcePlural: '',
    translation: '',
    translationPlural: '',
    pos: 'noun',
    note: '',
  };
  adding.value = true;
}

async function add(): Promise<void> {
  const plural = fresh.value.sourcePlural.trim();

  try {
    const entry = await createEntry({
      sourceText: fresh.value.sourceText,
      ...(plural
        ? { sourcePlural: plural, translationPlural: fresh.value.translationPlural }
        : {}),
      translation: fresh.value.translation,
      pos: fresh.value.pos.trim() || 'noun',
      ...(fresh.value.note.trim() ? { note: fresh.value.note.trim() } : {}),
    });

    adding.value = false;
    await load();
    select(entry);
  } catch (err) {
    alert('Kayıt eklenemedi: ' + String(err));
  }
}

async function removeRow(entry: GlossaryEntry): Promise<void> {
  if (!confirm(`"${entry.sourceText}" → "${entry.translation}" kaydı silinsin mi?`)) return;

  try {
    await deleteEntry(entry.id);
    if (selected.value?.id === entry.id) {
      selected.value = null;
    }
    selection.ids.value.delete(entry.id);
    await load();
    notice.value = 'Kayıt silindi.';
  } catch (err) {
    alert('Kayıt silinemedi: ' + String(err));
  }
}

const canAdd = computed(
  () =>
    Boolean(fresh.value.sourceText.trim()) &&
    Boolean(fresh.value.translation.trim()) &&
    Boolean(fresh.value.sourcePlural.trim()) === Boolean(fresh.value.translationPlural.trim()),
);

onMounted(async () => {
  await load();
});

watch(page, load);
</script>

<template>
  <div class="page-layout">
    <div class="page-header">
      <div>
        <h1 class="page-title">Sözlük</h1>
        <p class="page-desc">
          Kişisel sözlüğünüz: WordPress Türkiye resmî sözlüğü, Terim Bankası’ndan veya projelerden eklediğiniz ve elle yazdığınız kayıtlar. Her kaydın kelime türü vardır; hepsini serbestçe düzenleyebilir, tekli veya toplu silebilirsiniz. Çeviri doldururken önce Sözlük, sonra Terim Bankası kullanılır.
        </p>
      </div>
      <button class="btn primary" data-testid="open-add-form" @click="openForm">
        + Yeni Kayıt Ekle
      </button>
    </div>

    <!-- Filter & Search Deck -->
    <div class="filter-card">
      <div class="search-box" style="flex: 1.5;">
        <span class="search-icon">🔍</span>
        <input
          v-model="search"
          class="search-input"
          placeholder="İngilizce veya Türkçe kayıt ara..."
          @keyup.enter="applyFilters"
        />
      </div>

      <select v-model="scope" class="btn" aria-label="Arama Alanı" @change="applyFilters">
        <option value="">Kaynak + Çeviri</option>
        <option value="source">Yalnızca Kaynak</option>
        <option value="translation">Yalnızca Çeviri</option>
      </select>

      <select v-model="posFilter" class="btn" aria-label="Kelime Türü" @change="applyFilters">
        <option value="">Tüm Kelime Türleri</option>
        <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
      </select>

      <select v-model="provenanceFilter" class="btn" aria-label="Menşe" data-testid="provenance-filter" @change="applyFilters">
        <option value="">Menşe: Tümü</option>
        <option v-for="(label, value) in PROVENANCE_LABELS" :key="value" :value="value">{{ label }}</option>
      </select>

      <label class="filter-check" title="Kapalıyken büyük-küçük harf gözetilmez. Kaynakta I/İ/ı/i aynı sayılır; çeviride İ-i ve I-ı eşleşir">
        <input v-model="caseSensitive" type="checkbox" @change="applyFilters" />
        Harf duyarlı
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
        <select v-model="bulkPos" class="btn" style="padding: 4px 8px; font-size: 12px;" aria-label="Toplu kelime türü">
          <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
        </select>
        <button class="btn primary" :disabled="working" data-testid="bulk-set-pos" @click="bulkChangePos">
          Kelime Türünü Değiştir
        </button>
      </div>
      <button class="btn danger-btn" data-testid="bulk-delete" @click="bulkDelete">
        🗑️ Seçilenleri Sil ({{ selection.count.value.toLocaleString('tr') }})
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
              <th style="width: 170px;">Kelime Türü</th>
              <th style="min-width: 150px;">Açıklama / Not</th>
              <th style="text-align: center; width: 100px;">İşlemler</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="rows.length === 0">
              <td colspan="6" style="text-align: center; padding: 36px; color: var(--text-muted);">
                {{ loading ? 'Yükleniyor…' : 'Eşleşen Sözlük kaydı bulunamadı.' }}
              </td>
            </tr>
            <tr
              v-for="row in rows"
              :key="row.id"
              :class="{ active: selected?.id === row.id }"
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
                <span class="status-pill pos-pill">
                  {{ formatPos(row.pos) }}
                </span>
                <span class="origin-tag" :class="row.provenance ?? 'unknown'" style="margin-left: 4px;" data-testid="provenance-badge">
                  {{ provenanceLabel(row.provenance) }}
                </span>
              </td>
              <td>
                <div v-if="row.note" class="row-note" :title="row.note">
                  {{ row.note }}
                </div>
                <div v-else style="color: var(--text-subtle); font-size: 12px;">—</div>
              </td>
              <td style="text-align: center;" @click.stop>
                <div style="display: flex; gap: 4px; justify-content: center;">
                  <button
                    class="btn"
                    style="padding: 2px 8px; font-size: 11px;"
                    title="Detayları incele ve düzenle"
                    @click="select(row)"
                  >
                    Detay
                  </button>
                  <button
                    class="btn"
                    style="padding: 2px 6px; font-size: 11px; color: #f87171;"
                    title="Kaydı sil"
                    @click="removeRow(row)"
                  >
                    🗑️
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      <!-- Right Detail Inspector -->
      <aside v-if="selected" class="inspector-card" data-testid="inspector">
        <div class="inspector-header">
          <div>
            <div class="inspector-badge">
              <span class="status-pill pos-pill">{{ formatPos(selected.pos) }}</span>
              <span class="origin-tag" :class="selected.provenance ?? 'unknown'" data-testid="inspector-provenance">
                Menşe: {{ provenanceLabel(selected.provenance) }}
              </span>
            </div>
            <h3 class="inspector-title">
              <Reveal v-if="revealSpaces" :value="selected.sourceText" clickable @insert="insertIntoTranslation" />
              <span v-else>{{ selected.sourceText }}</span>
            </h3>
          </div>
          <button class="btn close-btn" title="Kapat" @click="selected = null">✕</button>
        </div>

        <!-- Source edit -->
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>İngilizce Kaynak</span>
          </div>
          <textarea v-model="draftSource" class="edit-area" rows="2" data-testid="draft-source" />
          <div v-if="revealSpaces && hasInvisible(draftSource)" class="box-block" data-testid="draft-source-reveal">
            <Reveal :value="draftSource" clickable @insert="insertIntoTranslation" />
          </div>
        </div>
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>İngilizce Kaynak (Çoğul, varsa)</span>
          </div>
          <textarea v-model="draftSourcePlural" class="edit-area" rows="2" data-testid="draft-source-plural" />
          <div v-if="revealSpaces && hasInvisible(draftSourcePlural)" class="box-block" data-testid="draft-source-plural-reveal">
            <Reveal :value="draftSourcePlural" clickable @insert="insertIntoTranslation" />
          </div>
        </div>

        <!-- Translation Edit -->
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>{{ draftSourcePlural.trim() ? 'Türkçe Çeviri (Tekil)' : 'Türkçe Karşılık' }}</span>
            <button class="link-btn" title="Orijinal kaynak metni çeviri kutusuna kopyalar" @click="draft = draftSource">
              Kaynağı Kopyala
            </button>
          </div>
          <textarea
            :ref="bindOne"
            v-model="draft"
            class="edit-area"
            rows="3"
            data-testid="draft-translation"
            @focus="caret.remember('one')"
            @blur="caret.remember('one')"
            @keydown.ctrl.enter.prevent="save"
          />
        </div>

        <!-- Plural Edit -->
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>Türkçe Çeviri (Çoğul, çoğul kaynak varsa)</span>
          </div>
          <textarea
            :ref="bindMany"
            v-model="draftPlural"
            class="edit-area"
            rows="3"
            data-testid="draft-translation-plural"
            @focus="caret.remember('many')"
            @blur="caret.remember('many')"
            @keydown.ctrl.enter.prevent="save"
          />
        </div>

        <!-- Kelime Türü Edit -->
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>Kelime Türü</span>
          </div>
          <select v-model="draftPos" class="search-input" style="padding: 6px 10px;" data-testid="draft-pos">
            <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
            <option v-if="!POS_OPTIONS.some((pos) => pos.value === draftPos)" :value="draftPos">{{ formatPos(draftPos) }}</option>
          </select>
        </div>

        <!-- Note edit -->
        <div class="inspector-field">
          <div class="inspector-field-label">
            <span>Açıklama / Not</span>
          </div>
          <input
            v-model="draftNote"
            class="search-input"
            placeholder="Açıklama notu ekleyin..."
          />
        </div>

        <!-- Actions -->
        <div class="inspector-actions">
          <button
            class="btn primary"
            style="flex: 1; justify-content: center;"
            :disabled="saving"
            data-testid="save-entry"
            @click="save"
          >
            {{ saving ? 'Kaydediliyor…' : 'Kaydet (Ctrl+Enter)' }}
          </button>
          <button
            class="btn"
            style="color: #f87171; border-color: rgba(248, 113, 113, 0.4);"
            title="Bu kaydı kalıcı olarak sil"
            data-testid="delete-entry"
            @click="removeRow(selected)"
          >
            Sil
          </button>
        </div>

        <p v-if="notice" class="notice-strip">{{ notice }}</p>
      </aside>
    </div>

    <!-- Modal: Yeni Kayıt Ekle -->
    <div v-if="adding" class="backdrop" @click.self="adding = false">
      <div class="modal" style="max-width: 520px;">
        <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-default); padding-bottom: 10px;">
          <h3 style="margin: 0; color: #fff; font-size: 16px;">Yeni Sözlük Kaydı</h3>
          <button class="btn" style="padding: 2px 8px;" @click="adding = false">✕</button>
        </div>

        <div style="display: flex; flex-direction: column; gap: 12px; margin-top: 14px;">
          <div>
            <label class="form-label">İngilizce Kaynak (Tekil): *</label>
            <textarea
              v-model="fresh.sourceText"
              class="search-input"
              rows="2"
              placeholder="Örn: Checkout"
            />
          </div>

          <div>
            <label class="form-label">İngilizce Kaynak (Çoğul - Varsa):</label>
            <textarea
              v-model="fresh.sourcePlural"
              class="search-input"
              rows="2"
              placeholder="Örn: Checkouts"
            />
          </div>

          <div>
            <label class="form-label">Türkçe Karşılık (Tekil): *</label>
            <textarea
              v-model="fresh.translation"
              class="search-input"
              rows="2"
              placeholder="Örn: Ödeme"
            />
          </div>

          <div v-if="fresh.sourcePlural">
            <label class="form-label">Türkçe Karşılık (Çoğul): *</label>
            <textarea
              v-model="fresh.translationPlural"
              class="search-input"
              rows="2"
              placeholder="Örn: Ödemeler"
            />
          </div>

          <div>
            <label class="form-label">Kelime Türü: *</label>
            <select v-model="fresh.pos" class="search-input" style="padding: 6px 10px;">
              <option v-for="pos in POS_OPTIONS" :key="pos.value" :value="pos.value">{{ pos.option }}</option>
            </select>
          </div>

          <div>
            <label class="form-label">Açıklama / Not (Opsiyonel):</label>
            <input
              v-model="fresh.note"
              class="search-input"
              placeholder="Kullanım alanı veya açıklama notu..."
            />
          </div>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; border-top: 1px solid var(--border-default); padding-top: 12px;">
          <button class="btn" @click="adding = false">İptal</button>
          <button class="btn primary" :disabled="!canAdd" data-testid="submit-add" @click="add">
            Kaydı Ekle
          </button>
        </div>
      </div>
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
  gap: 10px;
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid rgba(239, 68, 68, 0.3);
  border-radius: 6px;
  padding: 8px 14px;
}

.bulk-count {
  font-size: 13px;
  font-weight: 700;
  color: #f87171;
}

.danger-btn {
  background: #dc2626 !important;
  color: #fff !important;
  border-color: #b91c1c !important;
  padding: 4px 12px;
  font-size: 12px;
  font-weight: 600;
}

.danger-btn:hover {
  background: #b91c1c !important;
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

.status-pill.pos-pill {
  background: rgba(168, 85, 247, 0.15);
  color: #c084fc;
}

.origin-tag {
  display: inline-block;
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 4px;
  font-weight: 600;
}

.origin-tag.wporg {
  background: rgba(59, 130, 246, 0.15);
  color: #60a5fa;
}

.origin-tag.termbank {
  background: rgba(245, 158, 11, 0.15);
  color: #fbbf24;
}

.origin-tag.project {
  background: rgba(168, 85, 247, 0.15);
  color: #c084fc;
}

.origin-tag.manual {
  background: rgba(16, 185, 129, 0.15);
  color: #34d399;
}

.origin-tag.unknown {
  background: rgba(148, 163, 184, 0.15);
  color: #94a3b8;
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

.inspector-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.inspector-field-label {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11px;
  font-weight: 700;
  text-transform: uppercase;
  color: var(--text-muted);
}

.edit-area {
  width: 100%;
  background: var(--bg-canvas);
  border: 1px solid var(--border-default);
  border-radius: 4px;
  padding: 8px 10px;
  font-size: 13px;
  color: #fff;
  font-family: inherit;
  resize: vertical;
}

.edit-area:focus {
  outline: none;
  border-color: #3b82f6;
}

.inspector-note-box {
  background: var(--bg-canvas);
  border: 1px solid var(--border-subtle);
  border-radius: 4px;
  padding: 8px 10px;
}

.inspector-actions {
  display: flex;
  gap: 8px;
  margin-top: 4px;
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

.form-label {
  display: block;
  font-size: 11px;
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  margin-bottom: 4px;
}

.backdrop {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.7);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 1000;
}

.modal {
  background: var(--bg-surface);
  border: 1px solid var(--border-default);
  border-radius: 8px;
  padding: 20px;
  width: 100%;
  box-shadow: 0 10px 25px rgba(0, 0, 0, 0.5);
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

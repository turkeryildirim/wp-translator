<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  enabledAgents,
  getCompletionProjects,
  getCompletionStatus,
  resumeCompletion,
  scanCompletionProjects,
  startCompletion,
  stopCompletion,
  stopCompletionScan,
  type AiAgent,
  type CompletionLog,
  type CompletionProject,
  type CompletionScope,
  type CompletionState,
  type PipelineView,
} from './api.ts';
import { notify } from './notify.ts';
import PipelineTable from './PipelineTable.vue';

const state = ref<CompletionState>({
  running: false,
  phase: 'idle',
  projectsTotal: 0,
  projectsCompleted: 0,
  active: [],
  workers: { busy: 0, total: 0 },
  projectsProgress: 0,
  sent: 0,
  leftEmpty: 0,
  droppedUpstream: 0,
  skippedProjects: 0,
  failedProjects: 0,
  logs: [],
  runId: '',
  engine: '',
  model: '',
  scan: {
    id: '',
    running: false,
    family: 'all',
    pageFamily: 'plugin',
    page: 0,
    pages: 0,
    checked: 0,
    found: 0,
    cancelled: false,
    finished: false,
  },
});

/** The enabled AI tools only; the picker never offers one the owner switched off. */
const agents = ref<AiAgent[]>([]);
const engineChoice = ref('');
const family = ref<CompletionScope>('all');
const projects = ref<CompletionProject[]>([]);
/** Project paths ticked in the list. */
const selected = ref<string[]>([]);
/** The scan request is on its way; after that the status says whether it runs. */
const scanRequested = ref(false);
const scanning = computed(() => scanRequested.value || state.value.scan.running);
const starting = ref(false);
const stopping = ref(false);
const logContainer = ref<HTMLElement | null>(null);
const pipeline = ref<InstanceType<typeof PipelineTable> | null>(null);
let pollTimer: ReturnType<typeof setInterval> | null = null;

const FAMILY_LABELS: Record<string, string> = { plugin: 'Eklenti', theme: 'Tema' };

const modelOf = (agent: AiAgent): string => agent.model.trim() || agent.defaultModel.trim() || 'varsayılan model';

/** The tool a run would start with: the picked one, or the only enabled one. */
const pickedAgent = computed(
  () => agents.value.find((a) => a.id === engineChoice.value) ?? (agents.value.length === 1 ? agents.value[0] : undefined),
);

const working = computed(() => {
  if (state.value.running && state.value.engine) return `${state.value.engine} / ${state.value.model || 'varsayılan model'}`;
  const agent = pickedAgent.value;
  return agent ? `${agent.name} / ${modelOf(agent)}` : null;
});

const isRunning = computed(() => state.value.running);
/** While a run or a scan is going, only "Durdur" stays usable. */
const busy = computed(() => isRunning.value || scanning.value || starting.value);

const selectable = computed(() => projects.value.filter((p) => p.selectable));
const hasList = computed(() => projects.value.length > 0);
const allSelected = computed(() => selectable.value.length > 0 && selected.value.length === selectable.value.length);
/** The stored run, as the progress table last read it. */
const storedRun = ref<PipelineView['run']>(null);
/** The owner picked a tool on this screen; it is not overridden. */
const engineTouched = ref(false);
/** A resumable run preselects its own tool while that is still enabled. */
watch([storedRun, agents], () => {
  const engine = storedRun.value?.resumable ? storedRun.value.config.engine : undefined;
  const stored = agents.value.find((a) => a.id === engine);
  if (stored && !engineTouched.value) engineChoice.value = stored.id;
});
/** The model a resume runs with: the tool's configured one, else (same tool) the stored run's. */
const resumeModel = (agent: AiAgent, run: NonNullable<PipelineView['run']>): string | undefined =>
  agent.model.trim() || agent.defaultModel.trim() || (agent.id === run.config.engine ? run.config.model : '') || undefined;
const noEngine = computed(() => agents.value.length === 0);
/** Both start buttons name their projects explicitly; the server has no "all by omission". */
const cannotStartSelected = computed(() => noEngine.value || selected.value.length === 0);
const cannotStartAll = computed(() => noEngine.value || selectable.value.length === 0);

function toggleAll(on: boolean): void {
  selected.value = on ? selectable.value.map((p) => p.projectPath) : [];
}

// A list belongs to the scope it was fetched for.
watch(family, () => {
  projects.value = [];
  selected.value = [];
});

/** Theme scopes read no plugin pages, so they show neither the hint nor the plugin counter. */
const readsPluginPages = (scope: CompletionScope): boolean => scope !== 'theme' && scope !== 'top-theme';

const progressPercent = computed(() => {
  const total = state.value.projectsTotal;
  if (total === 0) return 0;
  const finished = state.value.running ? state.value.projectsProgress : state.value.projectsCompleted;
  return Math.min(100, Math.round((finished / total) * 100));
});

const phaseLabel = computed(() => {
  if (scanning.value && !isRunning.value) return 'Liste getiriliyor…';
  switch (state.value.phase) {
    case 'working':
      return 'Tamamlanıyor (Çalışıyor)';
    case 'stopping':
      return 'Durduruluyor…';
    case 'done':
      return 'Tamamlandı';
    case 'stopped':
      return 'Durduruldu';
    case 'error':
      return 'Hata Oluştu';
    default:
      return 'Boşta (Hazır)';
  }
});

const phaseClass = computed(() => {
  if (scanning.value) return 'waiting';
  switch (state.value.phase) {
    case 'working':
    case 'stopping':
      return 'waiting';
    case 'done':
      return 'ok';
    case 'error':
      return 'danger';
    default:
      return 'muted';
  }
});

watch(
  () => state.value.logs.length,
  async () => {
    await nextTick();
    if (logContainer.value) logContainer.value.scrollTop = logContainer.value.scrollHeight;
  },
);

/**
 * "Temizle" empties the list on screen only; the server keeps its rolling log
 * and every poll sends all of it back. The last entry cleared is remembered, and
 * what the next polls bring is shown only after it.
 */
let clearedThrough: CompletionLog | null = null;

const sameLog = (a: CompletionLog, b: CompletionLog): boolean =>
  a.time === b.time && a.level === b.level && a.text === b.text;

function afterCleared(logs: CompletionLog[]): CompletionLog[] {
  const marker = clearedThrough;
  if (!marker) return logs;
  for (let at = logs.length - 1; at >= 0; at -= 1) {
    if (sameLog(logs[at]!, marker)) return logs.slice(at + 1);
  }
  return logs;
}

/** The scan this screen saw running (its end is announced), and the one whose end is handled. */
let watchedScan = '';
let handledScan = '';

/**
 * Follows the background scan, including one found running or finished when the
 * screen opens. Each scan's end is handled once, so a list the owner closed or
 * left by changing the scope does not come back with the next poll.
 */
async function followScan(): Promise<void> {
  const scan = state.value.scan;
  if (!scan.id) return;
  if (scan.running) {
    watchedScan = scan.id;
    family.value = scan.family;
    return;
  }
  if (handledScan === scan.id) return;
  handledScan = scan.id;
  const announce = watchedScan === scan.id;
  if (scan.error) {
    if (announce) notify('error', 'Projeler getirilemedi: ' + scan.error);
    return;
  }
  if (scan.cancelled) {
    if (announce) notify('ok', 'Liste getirme durduruldu.');
    return;
  }
  const scope = family.value;
  try {
    const res = await getCompletionProjects();
    // A newer scan, or a scope picked meanwhile: this list is not the one asked for.
    if (res.scanId !== scan.id || family.value !== scope) return;
    family.value = res.family;
    await nextTick(); // the scope watcher empties the list first
    projects.value = res.projects;
    selected.value = []; // nothing is ticked for the owner: a run sends without a per-row review
    if (!announce) return;
    if (res.projects.length === 0) {
      const popular = res.family === 'top-plugin' || res.family === 'top-theme';
      notify('ok', popular ? 'Tamamlanacak işi olan proje bulunamadı.' : '%50 eşiğini geçen, tamamlanacak işi olan proje bulunamadı.');
    }
    else notify('ok', `${res.projects.length} proje listelendi.`);
  } catch {
    handledScan = ''; // the next poll tries again
  }
}

function applyState(next: CompletionState): void {
  state.value = { ...next, logs: afterCleared(next.logs) };
  void followScan();
}

async function refreshStatus(): Promise<void> {
  try {
    applyState(await getCompletionStatus());
    pipeline.value?.poll(state.value.running);
  } catch {
    // Silent on network poll fail
  }
}

async function handleScan(): Promise<void> {
  scanRequested.value = true;
  try {
    const { scan } = await scanCompletionProjects(family.value);
    // Only once the scan was accepted: a refused one leaves the list as it was.
    projects.value = [];
    selected.value = [];
    watchedScan = scan.id;
    state.value.scan = scan;
    await refreshStatus();
  } catch (err: unknown) {
    notify('error', 'Projeler getirilemedi: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    scanRequested.value = false;
  }
}

async function handleStart(all: boolean): Promise<void> {
  // The run writes to translate.wordpress.org, so it is always confirmed first.
  const targets = all ? selectable.value.map((p) => p.projectPath) : [...selected.value];
  if (targets.length === 0) return;
  const count = targets.length;
  const sure = confirm(
    `${count} proje için çevrilmemiş dizgeler (Sözlük, Terim Bankası, AI hafızası, model sırasıyla) çevrilecek, ` +
      "kalite kontrolünden geçenler onaylanarak translate.wordpress.org'a güncel (current) olarak gönderilecek " +
      've geçici yerel projeler silinecek.\n\n' +
      'Bu ekranda çeviriler sizin onayınız beklenmeden gönderilir.\n\n' +
      'Başlatılsın mı?',
  );
  if (!sure) return;

  starting.value = true;
  try {
    // A new run starts its own log; nothing of the old one is left to hide.
    clearedThrough = null;
    const agent = pickedAgent.value;
    applyState(
      await startCompletion({
        ...(agent ? { engine: agent.id, model: modelOf(agent) === 'varsayılan model' ? undefined : modelOf(agent) } : {}),
        targets,
      }),
    );
    notify('ok', 'Proje tamamlama başlatıldı.');
    await pipeline.value?.refresh();
  } catch (err: unknown) {
    notify('error', 'Başlatılamadı: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    starting.value = false;
  }
}

/** The stored run's unfinished projects, with the tool picked on this screen. */
async function handleResume(count: number): Promise<void> {
  const run = storedRun.value;
  const agent = pickedAgent.value;
  if (!run || !agent) return;
  const model = resumeModel(agent, run);
  const sure = confirm(
    `${count} proje için önceki tamamlama kaldığı yerden sürdürülecek: çevrilmemiş dizgeler çevrilecek, ` +
      "kalite kontrolünden geçenler onaylanarak translate.wordpress.org'a güncel (current) olarak gönderilecek " +
      've geçici yerel projeler silinecek.\n\n' +
      'Bu ekranda çeviriler sizin onayınız beklenmeden gönderilir.\n\n' +
      `Kullanılacak araç: ${agent.name} / ${model ?? 'varsayılan model'}\n\n` +
      'Sürdürülsün mü?',
  );
  if (!sure) return;

  starting.value = true;
  try {
    clearedThrough = null;
    applyState(await resumeCompletion({ engine: agent.id, model }));
    notify('ok', 'Proje tamamlama sürdürülüyor.');
    await pipeline.value?.refresh();
  } catch (err: unknown) {
    notify('error', 'Sürdürülemedi: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    starting.value = false;
  }
}

async function handleStop(): Promise<void> {
  stopping.value = true;
  try {
    if (!isRunning.value && scanning.value) {
      await stopCompletionScan();
      await refreshStatus();
      return;
    }
    applyState(await stopCompletion());
    notify('ok', 'Proje tamamlayıcı durduruldu.');
  } catch (err: unknown) {
    notify('error', 'Durdurulamadı: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    stopping.value = false;
  }
}

function clearLogs(): void {
  const last = state.value.logs[state.value.logs.length - 1];
  if (last) clearedThrough = { ...last };
  state.value.logs = [];
}

const props = defineProps<{ /** False while another screen is shown; the component stays mounted. */ active?: boolean }>();

const loadAgents = (): void => {
  void enabledAgents()
    .then((list) => {
      agents.value = list;
      if (list.length > 0 && !list.some((a) => a.id === engineChoice.value)) engineChoice.value = list[0]!.id;
    })
    .catch(() => {});
};

// Coming back from another screen: the tools enabled in Settings may have changed.
watch(() => props.active, (now, before) => {
  if (now && before === false) {
    loadAgents();
    void refreshStatus();
  }
});

onMounted(() => {
  loadAgents();
  void refreshStatus();
  pollTimer = setInterval(refreshStatus, 2000);
});

onUnmounted(() => {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
});
</script>

<template>
  <div class="page-layout">
    <div class="page-header">
      <div>
        <h1 class="page-title">Proje Tamamlayıcı</h1>
        <p class="page-desc">
          translate.wordpress.org'da en az %50'si çevrilmiş (bekleyen/fuzzy dahil) temaları ve stable, değilse dev alt projesi bu eşiği geçen eklentileri (yalnız o tarafı ve readme'sini), oranı en yüksek olandan başlayarak otomatik tamamlar: çevrilmemiş dizgeleri çevirir, kalite kontrolünden geçenleri güncel olarak gönderir, geçici yerel projeyi siler. Popüler 500 listelerinde eşik yoktur: işi olan her proje, etkin kurulum sayısına göre sıralanır.
        </p>
      </div>
      <div style="display: flex; align-items: center; gap: 10px;">
        <span class="status-pill" :class="phaseClass" style="font-size: 13px; padding: 6px 12px;">
          <span v-if="isRunning || scanning" class="inline-spinner" style="margin-right: 6px;"></span>
          {{ phaseLabel }}
        </span>
        <button v-if="busy" class="btn danger" data-testid="stop" :disabled="stopping || state.phase === 'stopping'" @click="handleStop">
          {{ stopping || state.phase === 'stopping' ? 'Durduruluyor…' : '⏹️ Durdur' }}
        </button>
      </div>
    </div>

    <!-- Yapılandırma Kartı -->
    <div class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div class="agent-card-header" style="border-bottom: 1px solid var(--border-default); padding-bottom: 12px; margin-bottom: 16px;">
        <div class="agent-name-wrap">
          <span style="font-size: 24px;">🧩</span>
          <div>
            <div class="agent-name" style="font-size: 15px;">Kapsam & Çeviri Aracı</div>
            <div style="font-size: 12px; color: var(--text-muted);">
              Bekleyen veya fuzzy önerileri de yerel eşleşme ve AI ile değerlendirilir; uygun kayıtlar tamamlamaya dahil edilir.
            </div>
          </div>
        </div>
      </div>

      <div>
        <label style="font-size: 12px; font-weight: 600; display: block; margin-bottom: 6px; color: var(--text-subtle);">
          KAPSAM
        </label>
        <div style="display: flex; flex-wrap: wrap; gap: 8px;">
          <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
            <input v-model="family" type="radio" value="all" :disabled="busy" />
            Tümü
          </label>
          <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
            <input v-model="family" type="radio" value="plugin" :disabled="busy" />
            Eklentiler
          </label>
          <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
            <input v-model="family" type="radio" value="theme" :disabled="busy" />
            Temalar
          </label>
          <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
            <input v-model="family" type="radio" value="top-plugin" :disabled="busy" />
            Popüler 500 eklenti
          </label>
          <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
            <input v-model="family" type="radio" value="top-theme" :disabled="busy" />
            Popüler 500 tema
          </label>
        </div>
      </div>

      <div style="margin-top: 14px; font-size: 12px; color: var(--text-subtle); display: flex; flex-wrap: wrap; align-items: center; gap: 8px;">
        <span style="font-weight: 600;">Çeviren araç:</span>
        <template v-if="agents.length > 1">
          <select v-model="engineChoice" @change="engineTouched = true" class="btn" data-testid="engine-select" :disabled="busy" style="padding: 4px 8px; font-size: 12px;">
            <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
          <span v-if="pickedAgent" data-testid="engine-model">Model: {{ modelOf(pickedAgent) }}</span>
        </template>
        <span v-else-if="working" data-testid="working">{{ working }}</span>
        <span v-else data-testid="no-engine" style="color: #ef4444;">Etkin bir yapay zekâ aracı yok. Başlatmak için Genel Ayarlar'dan bir araç etkinleştirin.</span>
      </div>

      <!-- Eylem Butonları -->
      <div style="margin-top: 18px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <button
          class="btn primary"
          data-testid="start"
          :disabled="busy || cannotStartSelected"
          style="background: #2563eb; border-color: #3b82f6; padding: 7px 16px; font-weight: 600;"
          @click="handleStart(false)"
        >
          <span v-if="starting" class="inline-spinner" style="margin-right: 6px;"></span>
          <span v-else style="margin-right: 6px;">▶️</span>
          Seçilenleri tamamla ({{ selected.length }})
        </button>

        <button
          class="btn"
          data-testid="start-all"
          :disabled="busy || cannotStartAll"
          style="padding: 7px 14px;"
          @click="handleStart(true)"
        >
          Tümünü tamamla
        </button>

        <button class="btn" data-testid="scan" :disabled="busy" style="padding: 7px 14px;" @click="handleScan">
          <span v-if="scanning" class="inline-spinner" style="margin-right: 6px;"></span>
          <span v-else style="margin-right: 6px;">🔍</span>
          Projeleri Getir
        </button>
        <span style="font-size: 12px; color: var(--text-muted);">
          <template v-if="scanning && readsPluginPages(family)">Her eklentinin sayfası tek tek okunuyor; listeyi getirmek {{ family === 'top-plugin' ? '15 dakika kadar' : 'birkaç dakika' }} sürebilir.</template>
          <template v-else-if="!hasList">Önce projeleri getirin; ardından tamamlayın.</template>
          <template v-else>Tamamlama WP.org'a yazar: kalite kontrolünden geçen çeviriler onayınız beklenmeden gönderilir.</template>
        </span>
      </div>
      <div v-if="state.scan.running" data-testid="scan-progress" style="font-size: 12px; margin-top: 10px;">
        {{ FAMILY_LABELS[state.scan.pageFamily] }} listesi: sayfa {{ state.scan.page }}/{{ state.scan.pages }} ·
        <template v-if="readsPluginPages(state.scan.family)">
          bakılan eklenti {{ state.scan.checked }}<template v-if="state.scan.total">/{{ state.scan.total }}</template> ·
        </template>
        bulunan {{ state.scan.found }}
      </div>
      <div v-else-if="state.scan.error" role="alert" data-testid="scan-error" style="font-size: 12px; margin-top: 10px; color: #ef4444;">
        Liste getirilemedi: {{ state.scan.error }}
      </div>
    </div>

    <!-- Proje Listesi -->
    <div v-if="hasList && !isRunning" class="agent-card" data-testid="list" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 12px; flex-wrap: wrap;">
        <div style="font-weight: 600; font-size: 14px;" data-testid="list-totals">
          {{ projects.length.toLocaleString('tr') }} proje ·
          {{ selectable.length.toLocaleString('tr') }} seçilebilir ·
          {{ projects.reduce((n, p) => n + p.remaining, 0).toLocaleString('tr') }} çevrilmemiş dizge
        </div>
        <button class="btn" :disabled="busy" style="padding: 2px 8px; font-size: 11px;" @click="projects = []; selected = []">Kapat</button>
      </div>
      <table class="table" style="width: 100%; font-size: 12px;">
        <thead>
          <tr style="text-align: left; color: var(--text-muted); border-bottom: 1px solid var(--border-default);">
            <th style="padding: 6px 8px; width: 28px;">
              <input type="checkbox" data-testid="select-all" :checked="allSelected" :disabled="busy" @change="toggleAll(($event.target as HTMLInputElement).checked)" />
            </th>
            <th style="padding: 6px 8px;">Tür</th>
            <th style="padding: 6px 8px;">Proje</th>
            <th style="padding: 6px 8px; text-align: right;" title="Bekleyen/fuzzy öneriler çevrilmiş sayılır. Eklentilerde yanında yazan alt projenin (stable ya da dev) oranıdır.">Tamamlanma</th>
            <th style="padding: 6px 8px; text-align: right;" title="Eklentilerde yalnız Tamamlanma sütununda yazan tarafın (kod ve readme) çevrilmemiş dizgeleri; temalarda projenin tamamı.">Kalan</th>
            <th style="padding: 6px 8px; text-align: right;" title="Eklentilerde yalnız Tamamlanma sütununda yazan tarafın (kod ve readme) bekleyen/fuzzy önerileri; temalarda projenin tamamı.">Bekleyen/Fuzzy</th>
            <th style="padding: 6px 8px;">Durum</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in projects" :key="p.projectPath" data-testid="list-row" style="border-bottom: 1px solid var(--border-subtle);">
            <td style="padding: 6px 8px;">
              <input v-model="selected" type="checkbox" :value="p.projectPath" :disabled="busy || !p.selectable" />
            </td>
            <td style="padding: 6px 8px; font-weight: 600; color: var(--text-subtle);">{{ FAMILY_LABELS[p.family] ?? p.family }}</td>
            <td style="padding: 6px 8px; font-weight: 500;">
              <a :href="p.url" target="_blank" rel="noopener" style="color: #3b82f6; text-decoration: none;">{{ p.name }} ↗</a>
            </td>
            <td style="padding: 6px 8px; font-weight: 600; text-align: right;">
              %{{ Math.floor(p.effectivePercent) }}
              <span v-if="p.measuredOn" style="font-weight: 400; font-size: 11px; color: var(--text-muted);">{{ p.measuredOn }}</span>
            </td>
            <td style="padding: 6px 8px; font-weight: 600; text-align: right;">{{ p.remaining.toLocaleString('tr') }}</td>
            <td style="padding: 6px 8px; font-weight: 600; text-align: right;">{{ p.waiting.toLocaleString('tr') }}</td>
            <td style="padding: 6px 8px; color: var(--text-muted);">{{ p.reason ?? '' }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Canlı Durum ve İstatistik Kartları -->
    <div v-if="state.phase !== 'idle'" class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px;">
        <div style="font-weight: 600; font-size: 15px;">
          Tamamlama Durumu
          <span style="font-size: 12px; font-weight: 400; color: var(--text-muted); margin-left: 8px;">
            Model: {{ state.engine }} / {{ state.model || 'varsayılan' }}
          </span>
        </div>
        <div style="font-size: 13px; font-weight: 600;">{{ progressPercent }}%</div>
      </div>

      <div style="width: 100%; height: 8px; background: var(--bg-canvas, #1f2937); border-radius: 4px; overflow: hidden; margin-bottom: 16px;">
        <div style="height: 100%; background: #3b82f6; transition: width 0.3s ease;" :style="{ width: `${progressPercent}%` }"></div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; margin-bottom: 14px;">
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Projeler</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 2px;">{{ state.projectsCompleted }} / {{ state.projectsTotal }}</div>
        </div>
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Model istekleri</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 2px;" data-testid="workers">Worker: {{ state.workers.busy }} / {{ state.workers.total }}</div>
        </div>
        <div style="padding: 10px; background: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.2); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: #22c55e; text-transform: uppercase; font-weight: 600;">Gönderilen</div>
          <div style="font-size: 20px; font-weight: 700; color: #22c55e; margin-top: 2px;" data-testid="sent-counter">{{ state.sent.toLocaleString('tr') }}</div>
        </div>
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Boş bırakılan</div>
          <div style="font-size: 20px; font-weight: 700; color: var(--text-muted); margin-top: 2px;">{{ state.leftEmpty.toLocaleString('tr') }}</div>
        </div>
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Bu arada çevrilmiş</div>
          <div style="font-size: 20px; font-weight: 700; color: var(--text-muted); margin-top: 2px;">{{ state.droppedUpstream.toLocaleString('tr') }}</div>
        </div>
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Atlanan / Başarısız proje</div>
          <div style="font-size: 20px; font-weight: 700; color: var(--text-muted); margin-top: 2px;">{{ state.skippedProjects }} / {{ state.failedProjects }}</div>
        </div>
      </div>

      <div v-if="state.error" style="font-size: 12px; color: #ef4444; margin-bottom: 8px;" data-testid="run-error">{{ state.error }}</div>

      <!-- Etkin alt projeler -->
      <div v-if="state.active.length > 0 && state.running" style="font-size: 12px; color: var(--text-muted);" data-testid="active-list">
        <div
          v-for="item in state.active"
          :key="`${item.url} ${item.subProject}`"
          data-testid="active-item"
          style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-top: 4px;"
        >
          <a :href="item.url" target="_blank" rel="noopener" style="color: #3b82f6; text-decoration: none;">{{ item.name }} ↗</a>
          <span>{{ item.subProject }} · {{ item.step }}</span>
          <span v-if="item.unitsTotal > 0">· {{ item.unitsDone.toLocaleString('tr') }} / {{ item.unitsTotal.toLocaleString('tr') }}</span>
        </div>
      </div>
    </div>

    <PipelineTable ref="pipeline" kind="completion" :disabled="busy || noEngine" @resume="handleResume" @run="storedRun = $event" />

    <!-- Canlı İşlem Günlüğü -->
    <div class="agent-card" style="border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
        <div style="font-weight: 600; font-size: 14px; display: flex; align-items: center; gap: 8px;">
          <span>📋 Canlı İşlem Akışı</span>
          <span v-if="state.logs.length > 0" class="status-pill muted" style="font-size: 10px; padding: 1px 6px;">
            {{ state.logs.length }} kayıt
          </span>
        </div>
        <button class="btn" style="padding: 2px 8px; font-size: 11px;" :disabled="busy || state.logs.length === 0" @click="clearLogs">
          Temizle
        </button>
      </div>

      <div
        ref="logContainer"
        style="
          height: 320px;
          overflow-y: auto;
          background: #0d1117;
          border: 1px solid var(--border-default);
          border-radius: 6px;
          padding: 10px;
          font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
          font-size: 12px;
          line-height: 1.5;
        "
      >
        <div v-if="state.logs.length === 0" style="color: #6e7681; font-style: italic; padding: 20px; text-align: center;">
          Henüz işlem kaydı yok. Projeleri getirip tamamlamayı başlattıktan sonra akışı buradan izleyebilirsiniz.
        </div>
        <div v-for="(log, idx) in state.logs" :key="idx" style="margin-bottom: 4px; display: flex; gap: 8px;">
          <span style="color: #6e7681; flex-shrink: 0;">[{{ log.time }}]</span>
          <span
            :style="{
              color:
                log.level === 'success'
                  ? '#3fb950'
                  : log.level === 'warn'
                    ? '#d29922'
                    : log.level === 'error'
                      ? '#f85149'
                      : '#8b949e',
            }"
          >
            {{ log.text }}
          </span>
        </div>
      </div>
    </div>
  </div>
</template>

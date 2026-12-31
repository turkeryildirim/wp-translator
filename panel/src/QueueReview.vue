<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue';
import {
  enabledAgents,
  getQueueActions,
  getQueueWorkerStatus,
  type AiAgent,
  type QueueAction,
  type QueueLog,
  resumeQueueWorker,
  scanQueuePreview,
  startQueueWorker,
  stopQueueScan,
  stopQueueWorker,
  type QueueProjectPreview,
  type QueueWorkerConfig,
  type QueueWorkerState,
  type PipelineView,
} from './api.ts';
import { notify } from './notify.ts';
import PipelineTable from './PipelineTable.vue';

const state = ref<QueueWorkerState>({
  running: false,
  phase: 'idle',
  mode: 'apply',
  targetsTotal: 0,
  targetsCompleted: 0,
  currentProject: '',
  currentQueue: '',
  rowsTotal: 0,
  rowsExpected: 0,
  rowsProcessed: 0,
  approved: 0,
  rejected: 0,
  alreadyApproved: 0,
  alreadyRejected: 0,
  updated: 0,
  skipped: 0,
  logs: [],
  runId: '',
  engine: '',
  model: '',
  workers: { busy: 0, total: 0 },
  prepared: 0,
});

/** The enabled AI tools only; the picker never offers one the owner switched off. */
const agents = ref<AiAgent[]>([]);
const engineChoice = ref('');
const actions = ref<QueueAction[]>([]);
const actionsTotal = ref(0);
const actionFilter = ref('');
const auditPage = ref(0);
const AUDIT_PAGE_SIZE = 100;
const copiedId = ref<number | null>(null);

const ACTION_LABELS: Record<string, string> = {
  approved: 'Onaylandı',
  rejected: 'Reddedildi',
  updated: 'Öneriyle güncellendi',
  candidate_update: 'Güncellemeye uygun (yazılmadı)',
  update_error: 'Güncelleme hatası',
  update_failed: 'Güncelleme yapılamadı',
  update_indeterminate: 'Güncelleme belirsiz',
  left_approvable: 'Uygun, onaylanmadı',
  left_rejectable: 'Uygun değil, kuyrukta bırakıldı',
  candidate_approve: 'Onaya uygun (yazılmadı)',
  candidate_reject: 'Rete uygun (yazılmadı)',
  already_approved: 'Zaten onaylı',
  already_rejected: 'Zaten reddedilmiş',
  skipped: 'Atlandı',
  approve_error: 'Onay hatası',
  reject_error: 'Ret hatası',
  approve_failed: 'Onay yapılamadı',
  reject_failed: 'Ret yapılamadı',
  approve_indeterminate: 'Onay belirsiz',
  reject_indeterminate: 'Ret belirsiz',
};

const BASIS_LABELS: Record<string, string> = {
  check: 'Kontrol',
  glossary: 'Sözlük / Terim Bankası',
  memory: 'Hafıza',
  model: 'Model',
};

const actionClass = (action: string): string => {
  if (action === 'approved' || action === 'candidate_approve' || action === 'already_approved') return 'ok';
  if (action === 'updated' || action === 'candidate_update') return 'ok';
  if (action === 'rejected' || action === 'candidate_reject' || action === 'already_rejected') return 'danger';
  if (action.endsWith('_error') || action.endsWith('_failed') || action.endsWith('_indeterminate')) return 'danger';
  return 'muted';
};

const onOff = (on: boolean | undefined): string => (on ? 'AÇIK' : 'kapalı');

const modelOf = (agent: AiAgent): string => agent.model.trim() || agent.defaultModel.trim() || 'varsayılan model';

/** The tool a run would start with: the picked one, or the only enabled one. */
const pickedAgent = computed(
  () => agents.value.find((a) => a.id === engineChoice.value) ?? (agents.value.length === 1 ? agents.value[0] : undefined),
);

/** Which engine/model will judge, or is judging now. */
const judging = computed(() => {
  if (state.value.running && state.value.engine) return `${state.value.engine} / ${state.value.model || 'varsayılan model'}`;
  const agent = pickedAgent.value;
  return agent ? `${agent.name} / ${modelOf(agent)}` : null;
});

const localTime = (utc: string): string => {
  const at = new Date(`${utc.replace(' ', 'T')}Z`);
  return Number.isNaN(at.getTime()) ? utc : at.toLocaleString('tr-TR');
};

const ACTION_FILTER_NONE = '';

async function refreshActions(): Promise<void> {
  // The table holds the latest run only, so every row of it is shown.
  try {
    const res = await getQueueActions({
      ...(actionFilter.value !== ACTION_FILTER_NONE ? { action: actionFilter.value } : {}),
      limit: AUDIT_PAGE_SIZE,
      offset: auditPage.value * AUDIT_PAGE_SIZE,
    });
    actions.value = res.rows;
    actionsTotal.value = res.total;
  } catch {
    // Silent on network poll fail
  }
}

async function copyProposal(row: QueueAction): Promise<void> {
  if (!row.proposal) return;
  try {
    await navigator.clipboard.writeText(row.proposal);
    copiedId.value = row.id;
    setTimeout(() => {
      if (copiedId.value === row.id) copiedId.value = null;
    }, 1500);
  } catch {
    notify('error', 'Panoya kopyalanamadı.');
  }
}

watch(actionFilter, () => {
  auditPage.value = 0;
  void refreshActions();
});

function turnAuditPage(step: number): void {
  const last = Math.max(0, Math.ceil(actionsTotal.value / AUDIT_PAGE_SIZE) - 1);
  auditPage.value = Math.min(last, Math.max(0, auditPage.value + step));
  void refreshActions();
}

const config = ref<QueueWorkerConfig>({
  family: 'all',
  mode: 'apply',
  autoApprove: true,
  autoReject: true,
  autoUpdate: false,
});

// Rejecting and updating exclude each other: ticking one clears the other.
watch(() => config.value.autoUpdate, (on) => { if (on) config.value.autoReject = false; });
watch(() => config.value.autoReject, (on) => { if (on) config.value.autoUpdate = false; });

const previewProjects = ref<QueueProjectPreview[]>([]);
const previewTotals = ref({ projects: 0, waiting: 0, fuzzy: 0 });
/** Project paths ticked in the preview. */
const selected = ref<string[]>([]);
const scanningPreview = ref(false);
const startingWorker = ref(false);
const stoppingWorker = ref(false);
const logContainer = ref<HTMLElement | null>(null);
const pipeline = ref<InstanceType<typeof PipelineTable> | null>(null);
let pollTimer: ReturnType<typeof setInterval> | null = null;

watch(
  () => state.value.logs.length,
  async () => {
    await nextTick();
    if (logContainer.value) {
      logContainer.value.scrollTop = logContainer.value.scrollHeight;
    }
  },
);

const isRunning = computed(() => state.value.running);

/** While a run or a scan is going, only "Durdur" stays usable. */
const busy = computed(() => isRunning.value || scanningPreview.value || startingWorker.value);

const hasPreview = computed(() => previewProjects.value.length > 0);
const allSelected = computed(
  () => hasPreview.value && selected.value.length === previewProjects.value.length,
);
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
/** Nothing to evaluate: no tool, or no preview fetched yet (step 1 comes first). */
const cannotStart = computed(() => noEngine.value || !hasPreview.value);
/** Ticked rows are evaluated; with none ticked the whole previewed scope is. */
const startLabel = computed(() =>
  selected.value.length > 0 ? `Seçilenleri değerlendir (${selected.value.length})` : 'Tümünü değerlendir',
);

function toggleAll(on: boolean): void {
  selected.value = on ? previewProjects.value.map((p) => p.projectPath) : [];
}

// A preview belongs to the scope it was scanned for.
watch(
  () => config.value.family,
  () => {
    previewProjects.value = [];
    previewTotals.value = { projects: 0, waiting: 0, fuzzy: 0 };
    selected.value = [];
  },
);

const FAMILY_LABELS: Record<string, string> = { plugin: 'Eklenti', theme: 'Tema', patterns: 'Kalıp' };

const progressPercent = computed(() => {
  // Rows are the finer measure; one huge queue would otherwise sit at 0%.
  if (state.value.rowsExpected > 0) {
    return Math.min(100, Math.round((state.value.rowsProcessed / state.value.rowsExpected) * 100));
  }
  if (state.value.targetsTotal === 0) return 0;
  return Math.min(100, Math.round((state.value.targetsCompleted / state.value.targetsTotal) * 100));
});

const phaseLabel = computed(() => {
  switch (state.value.phase) {
    case 'scanning':
      return 'Kuyruklar Taranıyor…';
    case 'working':
      return 'İnceleniyor (Çalışıyor)';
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
  switch (state.value.phase) {
    case 'working':
    case 'scanning':
      return 'waiting';
    case 'done':
      return 'ok';
    case 'error':
      return 'danger';
    case 'stopped':
      return 'muted';
    default:
      return 'muted';
  }
});

/**
 * "Temizle" empties the list on screen only; the server keeps its rolling log
 * and every poll sends all of it back. The last entry cleared is remembered, and
 * what the next polls bring is shown only after it. A log that no longer holds
 * that entry — the window rolled past it, or a new run started over — is all
 * newer, so it shows whole.
 */
let clearedThrough: QueueLog | null = null;

const sameLog = (a: QueueLog, b: QueueLog): boolean =>
  a.time === b.time && a.level === b.level && a.text === b.text;

function afterCleared(logs: QueueLog[]): QueueLog[] {
  const marker = clearedThrough;
  if (!marker) return logs;
  for (let at = logs.length - 1; at >= 0; at -= 1) {
    if (sameLog(logs[at]!, marker)) return logs.slice(at + 1);
  }
  return logs;
}

function applyState(next: QueueWorkerState): void {
  state.value = { ...next, logs: afterCleared(next.logs) };
}

async function refreshStatus(): Promise<void> {
  try {
    applyState(await getQueueWorkerStatus());
    pipeline.value?.poll(state.value.running);
    await refreshActions();
  } catch (err: unknown) {
    // Silent on network poll fail
  }
}

async function handleScanPreview(): Promise<void> {
  scanningPreview.value = true;
  try {
    const res = await scanQueuePreview(config.value.family);
    if (res.cancelled) {
      notify('ok', 'Tarama durduruldu.');
      return;
    }
    previewProjects.value = res.projects;
    previewTotals.value = res.totals;
    selected.value = res.projects.map((p) => p.projectPath);
    if (res.projects.length === 0) {
      notify('ok', 'Bekleyen veya fuzzy girdisi olan proje bulunamadı.');
    } else {
      notify(
        'ok',
        `${res.totals.projects} proje: ${res.totals.waiting.toLocaleString('tr')} bekleyen, ${res.totals.fuzzy.toLocaleString('tr')} fuzzy.`,
      );
    }
  } catch (err: unknown) {
    notify('error', 'Kuyruklar taranamadı: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    scanningPreview.value = false;
  }
}

async function handleStart(): Promise<void> {
  // The run writes to translate.wordpress.org, so it is always confirmed first.
  const sure = confirm(
    'Tarayıcı translate.wordpress.org üzerinde bekleyen çevirileri değerlendirecek; ' +
      'ayarlara göre onaylayacak, reddedecek veya öneriyle güncelleyecek.\n\n' +
      `Uygun bulunanları onayla: ${onOff(config.value.autoApprove)}\n` +
      `Uygun bulunmayanları reddet: ${onOff(config.value.autoReject)}\n` +
      `Uygun bulunmayanları önerilerle güncelle: ${onOff(config.value.autoUpdate)}\n\n` +
      'Başlatılsın mı?',
  );
  if (!sure) return;

  startingWorker.value = true;
  try {
    // A new run starts its own log; nothing of the old one is left to hide.
    clearedThrough = null;
    const agent = pickedAgent.value;
    applyState(
      await startQueueWorker({
        ...config.value,
        mode: 'apply',
        ...(agent ? { engine: agent.id, model: modelOf(agent) === 'varsayılan model' ? undefined : modelOf(agent) } : {}),
        // Ticked projects only; with none ticked the whole previewed scope runs.
        ...(selected.value.length > 0 ? { targets: [...selected.value] } : {}),
      }),
    );
    notify('ok', 'Kuyruk değerlendirmesi başlatıldı.');
    await pipeline.value?.refresh();
  } catch (err: unknown) {
    notify('error', 'Tarayıcı başlatılamadı: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    startingWorker.value = false;
  }
}

/** The stored run's unfinished projects, with the tool picked on this screen; its options stay as they were. */
async function handleResume(count: number): Promise<void> {
  const run = storedRun.value;
  const agent = pickedAgent.value;
  if (!run || !agent) return;
  const model = resumeModel(agent, run);
  const sure = confirm(
    `${count} proje için önceki kuyruk değerlendirmesi kaldığı yerden sürdürülecek. ` +
      'Tarayıcı translate.wordpress.org üzerinde bekleyen çevirileri, o çalışmanın ayarlarıyla ' +
      'onaylayacak, reddedecek veya öneriyle güncelleyecek.\n\n' +
      `Uygun bulunanları onayla: ${onOff(run.config.autoApprove)}\n` +
      `Uygun bulunmayanları reddet: ${onOff(run.config.autoReject)}\n` +
      `Uygun bulunmayanları önerilerle güncelle: ${onOff(run.config.autoUpdate)}\n\n` +
      `Kullanılacak araç: ${agent.name} / ${model ?? 'varsayılan model'}\n\n` +
      'Sürdürülsün mü?',
  );
  if (!sure) return;

  startingWorker.value = true;
  try {
    clearedThrough = null;
    applyState(await resumeQueueWorker({ engine: agent.id, model }));
    notify('ok', 'Kuyruk değerlendirmesi sürdürülüyor.');
    await pipeline.value?.refresh();
  } catch (err: unknown) {
    notify('error', 'Sürdürülemedi: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    startingWorker.value = false;
  }
}

async function handleStop(): Promise<void> {
  stoppingWorker.value = true;
  try {
    if (!isRunning.value && scanningPreview.value) {
      await stopQueueScan();
      return;
    }
    applyState(await stopQueueWorker());
    notify('ok', 'Kuyruk tarayıcısı durduruldu.');
  } catch (err: unknown) {
    notify('error', 'Durdurulamadı: ' + (err instanceof Error ? err.message : String(err)));
  } finally {
    stoppingWorker.value = false;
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
        <h1 class="page-title">WP.org Bekleyen Kuyruk Tarayıcısı</h1>
        <p class="page-desc">
          translate.wordpress.org üzerindeki birikmiş bekleyen (waiting) ve belirsiz (fuzzy) önerileri yerel sözlük, terim bankası, üslup kuralları ve AI ile arka planda inceler.
        </p>
      </div>
      <div style="display: flex; align-items: center; gap: 10px;">
        <span class="status-pill" :class="phaseClass" style="font-size: 13px; padding: 6px 12px;">
          <span v-if="isRunning" class="inline-spinner" style="margin-right: 6px;"></span>
          {{ phaseLabel }}
        </span>
        <button
          v-if="busy"
          class="btn danger"
          data-testid="stop"
          :disabled="stoppingWorker"
          @click="handleStop"
        >
          {{ stoppingWorker ? 'Durduruluyor…' : '⏹️ Durdur' }}
        </button>
      </div>
    </div>

    <!-- Yapılandırma Kartı -->
    <div class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div class="agent-card-header" style="border-bottom: 1px solid var(--border-default); padding-bottom: 12px; margin-bottom: 16px;">
        <div class="agent-name-wrap">
          <span style="font-size: 24px;">⚙️</span>
          <div>
            <div class="agent-name" style="font-size: 15px;">Tarama & Karar Parametreleri</div>
            <div style="font-size: 12px; color: var(--text-muted);">
              Tarayıcının hangi projeleri ele alacağını ve kararların nasıl uygulanacağını belirleyin.
            </div>
          </div>
        </div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 20px;">
        <!-- Kapsam -->
        <div>
          <label style="font-size: 12px; font-weight: 600; display: block; margin-bottom: 6px; color: var(--text-subtle);">
            TARAMA KAPSAMI
          </label>
          <div style="display: flex; gap: 8px;">
            <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <input v-model="config.family" type="radio" value="all" :disabled="busy" />
              Tümü
            </label>
            <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <input v-model="config.family" type="radio" value="plugin" :disabled="busy" />
              Eklentiler
            </label>
            <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <input v-model="config.family" type="radio" value="theme" :disabled="busy" />
              Temalar
            </label>
            <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
              <input v-model="config.family" type="radio" value="patterns" :disabled="busy" />
              Kalıplar
            </label>
          </div>
        </div>
      </div>

      <!-- İşlem Seçenekleri -->
      <div style="margin-top: 16px; padding-top: 14px; border-top: 1px dashed var(--border-default); display: flex; flex-wrap: wrap; gap: 20px; align-items: center;">
        <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
          <input v-model="config.autoApprove" type="checkbox" :disabled="busy" />
          Uygun bulunanları onayla (kapalıysa kuyrukta bırakılır)
        </label>
        <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;">
          <input v-model="config.autoReject" type="checkbox" data-testid="auto-reject" :disabled="busy || config.autoUpdate" />
          Uygun bulunmayanları reddet (kapalıysa kuyrukta bırakılır)
        </label>
        <label class="check" style="font-size: 13px; cursor: pointer; display: inline-flex; align-items: center; gap: 6px;" title="Uygun bulunmayan girdi, değerlendirme sırasında üretilen öneriyle değiştirilir. Önerisi olmayan girdi kuyrukta bırakılır; hiçbir şey reddedilmez.">
          <input v-model="config.autoUpdate" type="checkbox" data-testid="auto-update" :disabled="busy || config.autoReject" />
          Uygun bulunmayanları önerilerle güncelle (önerisi yoksa kuyrukta bırakılır)
        </label>
        <span style="font-size: 11px; color: var(--text-muted); margin-left: auto;">
          ℹ️ Kararsız veya şüpheli kalan dizgeler hiçbir zaman otomatik reddedilmez; kuyrukta bırakılır.
        </span>
      </div>

      <div style="margin-top: 14px; font-size: 12px; color: var(--text-subtle); display: flex; flex-wrap: wrap; align-items: center; gap: 8px;">
        <span style="font-weight: 600;">Karar veren araç:</span>
        <template v-if="agents.length > 1">
          <select v-model="engineChoice" @change="engineTouched = true" class="btn" data-testid="engine-select" :disabled="busy" style="padding: 4px 8px; font-size: 12px;">
            <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name }}</option>
          </select>
          <span v-if="pickedAgent" data-testid="engine-model">Model: {{ modelOf(pickedAgent) }}</span>
        </template>
        <span v-else-if="judging" data-testid="judging">{{ judging }}</span>
        <span v-else data-testid="no-engine" style="color: #ef4444;">Etkin bir yapay zekâ aracı yok. Başlatmak için Genel Ayarlar'dan bir araç etkinleştirin.</span>
      </div>

      <!-- Eylem Butonları -->
      <div style="margin-top: 18px; display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
        <button
          class="btn primary"
          data-testid="start"
          :disabled="busy || cannotStart"
          style="background: #2563eb; border-color: #3b82f6; padding: 7px 16px; font-weight: 600;"
          @click="handleStart"
        >
          <span v-if="startingWorker" class="inline-spinner" style="margin-right: 6px;"></span>
          <span v-else style="margin-right: 6px;">▶️</span>
          {{ startLabel }}
        </button>

        <button
          class="btn"
          data-testid="scan"
          :disabled="busy"
          style="padding: 7px 14px;"
          @click="handleScanPreview"
        >
          <span v-if="scanningPreview" class="inline-spinner" style="margin-right: 6px;"></span>
          <span v-else style="margin-right: 6px;">🔍</span>
          Kuyrukları Önizle / Tara
        </button>
        <span style="font-size: 12px; color: var(--text-muted);">
          <template v-if="!hasPreview">Önce kuyrukları önizleyin; ardından değerlendirin.</template>
          <template v-else>Değerlendirme WP.org'a yazar; ayarlara göre onaylar, reddeder ya da kuyrukta bırakır.</template>
        </span>
      </div>
    </div>

    <!-- Önizleme Listesi (Varsa) -->
    <div v-if="hasPreview && !isRunning" class="agent-card" data-testid="preview" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 12px; flex-wrap: wrap;">
        <div style="font-weight: 600; font-size: 14px;" data-testid="preview-totals">
          {{ previewTotals.projects.toLocaleString('tr') }} proje ·
          {{ previewTotals.waiting.toLocaleString('tr') }} bekleyen ·
          {{ previewTotals.fuzzy.toLocaleString('tr') }} fuzzy
        </div>
        <button class="btn" :disabled="busy" style="padding: 2px 8px; font-size: 11px;" @click="previewProjects = []; selected = []">Kapat</button>
      </div>
      <table class="table" style="width: 100%; font-size: 12px;">
        <thead>
          <tr style="text-align: left; color: var(--text-muted); border-bottom: 1px solid var(--border-default);">
            <th style="padding: 6px 8px; width: 28px;">
              <input type="checkbox" data-testid="select-all" :checked="allSelected" :disabled="busy" @change="toggleAll(($event.target as HTMLInputElement).checked)" />
            </th>
            <th style="padding: 6px 8px;">Tür</th>
            <th style="padding: 6px 8px;">Proje</th>
            <th style="padding: 6px 8px; text-align: right;">Bekleyen</th>
            <th style="padding: 6px 8px; text-align: right;">Fuzzy</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="p in previewProjects" :key="p.projectPath" data-testid="preview-row" style="border-bottom: 1px solid var(--border-subtle);">
            <td style="padding: 6px 8px;">
              <input v-model="selected" type="checkbox" :value="p.projectPath" :disabled="busy" />
            </td>
            <td style="padding: 6px 8px; font-weight: 600; color: var(--text-subtle);">
              {{ FAMILY_LABELS[p.family] ?? p.family }}
            </td>
            <td style="padding: 6px 8px; font-weight: 500;">
              <a :href="p.url" target="_blank" rel="noopener" style="color: #3b82f6; text-decoration: none;">{{ p.name }} ↗</a>
            </td>
            <td style="padding: 6px 8px; font-weight: 600; text-align: right;">{{ p.waiting.toLocaleString('tr') }}</td>
            <td style="padding: 6px 8px; font-weight: 600; text-align: right;">{{ p.fuzzy.toLocaleString('tr') }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!-- Canlı Durum ve İstatistik Kartları -->
    <div v-if="state.phase !== 'idle'" class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 14px;">
        <div style="font-weight: 600; font-size: 15px;">
          İnceleme Durumu
          <span style="font-size: 12px; font-weight: 400; color: var(--text-muted); margin-left: 8px;">
            Model: {{ state.engine }} / {{ state.model || 'varsayılan' }}
          </span>
        </div>
        <div style="font-size: 13px; font-weight: 600;">
          {{ progressPercent }}%
        </div>
      </div>

      <!-- İlerleme Çubuğu -->
      <div style="width: 100%; height: 8px; background: var(--bg-canvas, #1f2937); border-radius: 4px; overflow: hidden; margin-bottom: 16px;">
        <div
          style="height: 100%; background: #3b82f6; transition: width 0.3s ease;"
          :style="{ width: `${progressPercent}%` }"
        ></div>
      </div>

      <!-- İstatistik Sayaçları -->
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; margin-bottom: 14px;">
        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Kuyruklar</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 2px;">
            {{ state.targetsCompleted }} / {{ state.targetsTotal }}
          </div>
        </div>

        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">İşlenen Dizge</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 2px;">
            {{ state.rowsProcessed.toLocaleString('tr') }}<template v-if="state.rowsExpected"> / {{ state.rowsExpected.toLocaleString('tr') }}</template>
          </div>
        </div>

        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Model istekleri</div>
          <div style="font-size: 20px; font-weight: 700; margin-top: 2px;" data-testid="workers">Worker: {{ state.workers.busy }} / {{ state.workers.total }}</div>
          <div style="font-size: 11px; color: var(--text-muted); margin-top: 2px;" data-testid="prepared">Önceden hazırlanan hedef: {{ state.prepared }}</div>
        </div>

        <div style="padding: 10px; background: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.2); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: #22c55e; text-transform: uppercase; font-weight: 600;">
            Onaylanan
          </div>
          <div style="font-size: 20px; font-weight: 700; color: #22c55e; margin-top: 2px;">
            {{ state.approved.toLocaleString('tr') }}
          </div>
        </div>

        <div style="padding: 10px; background: rgba(239, 68, 68, 0.1); border: 1px solid rgba(239, 68, 68, 0.2); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: #ef4444; text-transform: uppercase; font-weight: 600;">
            Reddedilen
          </div>
          <div style="font-size: 20px; font-weight: 700; color: #ef4444; margin-top: 2px;">
            {{ state.rejected.toLocaleString('tr') }}
          </div>
        </div>

        <div style="padding: 10px; background: rgba(59, 130, 246, 0.1); border: 1px solid rgba(59, 130, 246, 0.2); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: #3b82f6; text-transform: uppercase; font-weight: 600;">
            Öneriyle güncellenen
          </div>
          <div style="font-size: 20px; font-weight: 700; color: #3b82f6; margin-top: 2px;" data-testid="updated-counter">
            {{ state.updated.toLocaleString('tr') }}
          </div>
        </div>

        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;" data-testid="already-counters">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Zaten Onaylı / Reddedilmiş</div>
          <div style="font-size: 20px; font-weight: 700; color: var(--text-muted); margin-top: 2px;">
            {{ state.alreadyApproved.toLocaleString('tr') }} / {{ state.alreadyRejected.toLocaleString('tr') }}
          </div>
        </div>

        <div style="padding: 10px; background: var(--bg-subtle, #1a202c); border-radius: 6px; text-align: center;">
          <div style="font-size: 11px; color: var(--text-muted); text-transform: uppercase;">Kuyrukta bırakılan / Kararsız</div>
          <div style="font-size: 20px; font-weight: 700; color: var(--text-muted); margin-top: 2px;">
            {{ state.skipped.toLocaleString('tr') }}
          </div>
        </div>
      </div>

      <!-- Şu anki proje -->
      <div v-if="state.currentProject" style="font-size: 12px; color: var(--text-muted); display: flex; align-items: center; gap: 8px;">
        <span style="font-weight: 600; color: var(--text-default);">Aktif Proje:</span>
        <span>{{ state.currentProject }}</span>
        <a v-if="state.currentQueue" :href="state.currentQueue" target="_blank" rel="noopener" style="color: #3b82f6; text-decoration: none;">
          [Kuyruğu Aç ↗]
        </a>
      </div>
    </div>

    <PipelineTable ref="pipeline" kind="queue" :disabled="busy || noEngine" @resume="handleResume" @run="storedRun = $event" />

    <!-- Kararlar (kalıcı denetim kaydı) -->
    <div class="agent-card" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 12px; flex-wrap: wrap;">
        <div style="font-weight: 600; font-size: 14px;">
          Kararlar
          <span class="status-pill muted" style="font-size: 10px; padding: 1px 6px;">{{ actionsTotal }} kayıt</span>
        </div>
        <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap; font-size: 12px;">
          <select v-model="actionFilter" class="btn" data-testid="action-filter" :disabled="busy" style="padding: 4px 8px; font-size: 12px;">
            <option value="">Tüm kararlar</option>
            <option v-for="(label, key) in ACTION_LABELS" :key="key" :value="key">{{ label }}</option>
          </select>
        </div>
      </div>
      <div style="font-size: 11px; color: var(--text-muted); margin-bottom: 8px;">
        Öneriler yalnızca gösterilir; hiçbiri WordPress.org'a yazılmaz. Tarihler yerel güne göre, her iki uç dahil.
      </div>
      <div style="max-height: 420px; overflow: auto;">
        <table class="table" data-testid="actions-table" style="width: 100%; font-size: 12px;">
          <thead>
            <tr style="text-align: left; color: var(--text-muted); border-bottom: 1px solid var(--border-default);">
              <th style="padding: 6px 8px;">Tarih</th>
              <th style="padding: 6px 8px;">Proje</th>
              <th style="padding: 6px 8px;">Kaynak</th>
              <th style="padding: 6px 8px;">Gönderilen çeviri</th>
              <th style="padding: 6px 8px;">Karar</th>
              <th style="padding: 6px 8px;">Dayanak</th>
              <th style="padding: 6px 8px;">Araç / Model</th>
              <th style="padding: 6px 8px;">Gerekçe</th>
              <th style="padding: 6px 8px;">Öneri</th>
            </tr>
          </thead>
          <tbody>
            <tr v-if="actions.length === 0">
              <td colspan="9" style="padding: 14px; text-align: center; color: var(--text-muted); font-style: italic;">
                Bu süzgeçle eşleşen karar yok.
              </td>
            </tr>
            <tr v-for="row in actions" :key="row.id" style="border-bottom: 1px solid var(--border-subtle); vertical-align: top;">
              <td style="padding: 6px 8px; white-space: nowrap;" data-testid="action-time">{{ localTime(row.createdAt) }}</td>
              <td style="padding: 6px 8px;">{{ row.slug }}</td>
              <td style="padding: 6px 8px;">{{ row.source }}</td>
              <td style="padding: 6px 8px;">{{ row.translation }}</td>
              <td style="padding: 6px 8px;">
                <span class="status-pill" :class="actionClass(row.action)" style="font-size: 11px; padding: 2px 6px;">
                  {{ ACTION_LABELS[row.action] ?? row.action }}
                </span>
              </td>
              <td style="padding: 6px 8px;">
                <span v-if="row.basis" class="status-pill muted" data-testid="basis-badge" style="font-size: 11px; padding: 2px 6px;">
                  {{ BASIS_LABELS[row.basis] ?? row.basis }}
                </span>
              </td>
              <td style="padding: 6px 8px;" data-testid="action-engine">
                <template v-if="row.engine">{{ row.engine }} / {{ row.model }}</template>
              </td>
              <td style="padding: 6px 8px;">
                {{ row.reason }}
                <div v-if="row.httpError" style="color: #ef4444;">{{ row.httpError }}</div>
              </td>
              <td style="padding: 6px 8px;">
                <template v-if="row.proposal">
                  <span>{{ row.proposal }}</span>
                  <button class="btn" data-testid="copy-proposal" style="padding: 1px 6px; font-size: 11px; margin-left: 6px;" @click="copyProposal(row)">
                    {{ copiedId === row.id ? 'Kopyalandı' : 'Kopyala' }}
                  </button>
                </template>
                <span v-else-if="row.expected" style="color: var(--text-muted);">{{ row.expected }}</span>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style="display: flex; gap: 8px; align-items: center; margin-top: 8px; font-size: 12px;">
        <button class="btn" data-testid="audit-prev" :disabled="busy || auditPage === 0" style="padding: 2px 8px;" @click="turnAuditPage(-1)">Önceki</button>
        <span>Sayfa {{ auditPage + 1 }} / {{ Math.max(1, Math.ceil(actionsTotal / AUDIT_PAGE_SIZE)) }}</span>
        <button class="btn" data-testid="audit-next" :disabled="busy || (auditPage + 1) * AUDIT_PAGE_SIZE >= actionsTotal" style="padding: 2px 8px;" @click="turnAuditPage(1)">Sonraki</button>
      </div>
    </div>

    <!-- Canlı İşlem Günlüğü (Console Log) -->
    <div class="agent-card" style="border: 1px solid var(--border-default); background: var(--bg-surface);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
        <div style="font-weight: 600; font-size: 14px; display: flex; align-items: center; gap: 8px;">
          <span>📋 Canlı İşlem Akışı</span>
          <span v-if="state.logs.length > 0" class="status-pill muted" style="font-size: 10px; padding: 1px 6px;">
            {{ state.logs.length }} kayıt
          </span>
        </div>
        <button
          class="btn"
          style="padding: 2px 8px; font-size: 11px;"
          :disabled="busy || state.logs.length === 0"
          @click="clearLogs"
        >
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
          Henüz işlem kaydı yok. Önizledikten sonra "Değerlendir" ile işlem akışını buradan izleyebilirsiniz.
        </div>
        <div
          v-for="(log, idx) in state.logs"
          :key="idx"
          style="margin-bottom: 4px; display: flex; gap: 8px;"
        >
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

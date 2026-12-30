<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { getPipeline, type PipelineKind, type PipelineProject, type PipelineView } from './api.ts';
import Pager from './Pager.vue';

const props = defineProps<{
  kind: PipelineKind;
  /** A run or a scan is going, or no tool is enabled: resuming is not offered. */
  disabled?: boolean;
}>();

/** The screen confirms and resumes with its own tool picker; the number of projects it would take up. */
const emit = defineEmits<{
  (event: 'resume', count: number): void;
  /** The stored run as last read: its options are what a resume uses. */
  (event: 'run', run: PipelineView['run']): void;
}>();

const PAGE_SIZE = 50;

const STATUS_LABELS: Record<string, string> = {
  working: 'İşleniyor',
  unverified: 'Doğrulanamadı',
  failed: 'Başarısız',
  queued: 'Sırada',
  done: 'Tamamlandı',
  skipped: 'Atlandı',
};

const SUB_LABELS: Record<string, string> = {
  queued: 'Sırada',
  imported: 'İçe aktarıldı',
  translating: props.kind === 'queue' ? 'İnceleniyor' : 'Çevriliyor',
  ready: 'Gönderime hazır',
  sending: 'Gönderiliyor',
  sent: 'Gönderildi',
  failed: 'Başarısız',
  skipped: 'Atlandı',
  unverified: 'Doğrulanamadı',
};

const statusClass = (status: string): string => {
  if (status === 'done' || status === 'sent') return 'ok';
  if (status === 'failed' || status === 'unverified') return 'blocked';
  if (status === 'queued' || status === 'skipped') return 'untranslated';
  return 'waiting';
};

const view = ref<PipelineView>({ run: null, total: 0, projects: [] });
const page = ref(0);
const filter = ref('');
const open = ref<number[]>([]);
const loading = ref(false);
/** Answers arriving out of order are dropped. */
let latest = 0;

/** `busy` for a page or filter change only: a poll must not blink the pager. */
async function refresh(busy = false): Promise<void> {
  const ticket = ++latest;
  if (busy) loading.value = true;
  try {
    const next = await getPipeline(props.kind, {
      ...(filter.value ? { status: filter.value } : {}),
      limit: PAGE_SIZE,
      offset: page.value * PAGE_SIZE,
    });
    if (ticket !== latest) return;
    if (next.run?.id !== view.value.run?.id) open.value = [];
    view.value = next;
    emit('run', next.run);
    // The rows of the last page can leave the filter while a run works.
    if (page.value > 0 && next.projects.length === 0) {
      page.value = 0;
      void refresh();
    }
  } catch {
    // Silent on network poll fail
  } finally {
    if (ticket === latest) loading.value = false;
  }
}

/** Called with each status poll: reads while the screen's run goes, and once more until the record has ended too. */
function poll(running: boolean): void {
  if (running || view.value.run?.status === 'running') void refresh();
}

defineExpose({ refresh, poll });
onMounted(refresh);

watch(filter, () => {
  page.value = 0;
  void refresh(true);
});

function go(next: number): void {
  page.value = next;
  void refresh(true);
}

function toggle(id: number): void {
  open.value = open.value.includes(id) ? open.value.filter((x) => x !== id) : [...open.value, id];
}

const count = (value: number): string => value.toLocaleString('tr');
/** A queue's rows know only what is pending. */
const known = (value: number): string => (props.kind === 'queue' ? '—' : count(value));
const columns = computed(() => (props.kind === 'completion' ? 8 : 10));
const subName = (project: PipelineProject, path: string): string =>
  path === project.projectPath ? project.name : path.slice(project.projectPath.length + 1);
</script>

<template>
  <div v-if="view.run" class="agent-card" data-testid="pipeline" style="margin-bottom: 24px; border: 1px solid var(--border-default); background: var(--bg-surface);">
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; gap: 12px; flex-wrap: wrap;">
      <h2 style="font-weight: 600; font-size: 14px; margin: 0;">İşlemdeki Projeler</h2>
      <label style="font-size: 12px; color: var(--text-muted); display: inline-flex; align-items: center; gap: 6px;">
        Durum
        <select v-model="filter" class="btn" data-testid="pipeline-filter" style="padding: 2px 8px; font-size: 12px;">
          <option value="">Tümü</option>
          <option v-for="(label, status) in STATUS_LABELS" :key="status" :value="status">
            {{ label }} ({{ count(view.run.counts[status as PipelineProject['status']] ?? 0) }})
          </option>
        </select>
      </label>
    </div>

    <div v-if="view.run.resumable" data-testid="pipeline-resume" style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap; margin-bottom: 8px;">
      <span style="font-size: 12px;">Önceki çalışmada tamamlanmamış projeler var.</span>
      <button class="btn primary" data-testid="resume" :disabled="disabled" @click="emit('resume', view.run.resumableCount)">
        Kaldığı yerden devam et ({{ count(view.run.resumableCount) }} proje)
      </button>
    </div>
    <p v-if="view.run.counts.unverified > 0" data-testid="pipeline-unverified" style="font-size: 12px; color: var(--text-muted); margin: 0 0 8px;">
      "Doğrulanamadı" olanların gönderim sonucu bilinmiyor: translate.wordpress.org üzerinde kontrol edin. Bunlar yeniden denenmez.
    </p>
    <p v-if="view.run.error" style="font-size: 12px; color: #ef4444; margin: 0 0 8px;">{{ view.run.error }}</p>

    <div style="overflow-x: auto;">
    <table class="table" style="width: 100%; font-size: 12px;">
      <thead>
        <tr style="text-align: left; color: var(--text-muted); border-bottom: 1px solid var(--border-default);">
          <th style="padding: 6px 8px; width: 28px;"></th>
          <th style="padding: 6px 8px;">Proje</th>
          <th style="padding: 6px 8px;">Durum</th>
          <th style="padding: 6px 8px; text-align: right;">İşlenen / Toplam dizge</th>
          <th style="padding: 6px 8px;">{{ kind === 'completion' ? 'Tamamlanma' : 'İlerleme' }}</th>
          <template v-if="kind === 'completion'">
            <th style="padding: 6px 8px; text-align: right;">Gönderilen</th>
            <th style="padding: 6px 8px; text-align: right;">Boş bırakılan</th>
          </template>
          <template v-else>
            <th style="padding: 6px 8px; text-align: right;">Onay</th>
            <th style="padding: 6px 8px; text-align: right;">Ret</th>
            <th style="padding: 6px 8px; text-align: right;">Güncelleme</th>
            <th style="padding: 6px 8px; text-align: right;">Bırakılan</th>
          </template>
          <th style="padding: 6px 8px;">Not</th>
        </tr>
      </thead>
      <tbody>
        <template v-for="p in view.projects" :key="p.id">
          <tr data-testid="pipeline-row" style="border-bottom: 1px solid var(--border-subtle);">
            <td style="padding: 6px 8px;">
              <button
                class="btn"
                data-testid="pipeline-toggle"
                style="padding: 0 6px; font-size: 11px;"
                :aria-expanded="open.includes(p.id)"
                :aria-label="`${p.name}: alt projeler`"
                @click="toggle(p.id)"
              >
                {{ open.includes(p.id) ? '▾' : '▸' }}
              </button>
            </td>
            <td style="padding: 6px 8px; font-weight: 500;">
              <a :href="p.url" target="_blank" rel="noopener" style="color: #3b82f6; text-decoration: none;">{{ p.name }} ↗</a>
            </td>
            <td style="padding: 6px 8px;"><span class="status-pill" :class="statusClass(p.status)">{{ STATUS_LABELS[p.status] }}</span></td>
            <td style="padding: 6px 8px; text-align: right;">{{ count(p.workDone) }} / {{ count(p.workTotal) }}</td>
            <td style="padding: 6px 8px; white-space: nowrap;">
              <span
                role="progressbar"
                :aria-label="`${p.name}: yüzde`"
                :aria-valuenow="Math.floor(p.percent)"
                aria-valuemin="0"
                aria-valuemax="100"
                style="display: inline-block; width: 70px; height: 6px; background: var(--bg-canvas, #1f2937); border-radius: 3px; overflow: hidden; margin-right: 6px; vertical-align: middle;"
              >
                <span style="display: block; height: 100%; background: #3b82f6;" :style="{ width: `${p.percent}%` }"></span>
              </span>
              %{{ Math.floor(p.percent) }}
            </td>
            <template v-if="kind === 'completion'">
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.sent) }}</td>
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.left) }}</td>
            </template>
            <template v-else>
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.approved) }}</td>
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.rejected) }}</td>
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.updated) }}</td>
              <td style="padding: 6px 8px; text-align: right;">{{ count(p.left) }}</td>
            </template>
            <td style="padding: 6px 8px; color: var(--text-muted);">{{ p.note ?? '' }}</td>
          </tr>
          <tr v-if="open.includes(p.id)" data-testid="pipeline-subs">
            <td></td>
            <td :colspan="columns - 1" style="padding: 4px 8px 10px;">
              <span v-if="p.subProjects.length === 0" style="color: var(--text-muted);">Alt projeler henüz okunmadı.</span>
              <div v-for="s in p.subProjects" :key="`${s.projectPath} ${s.queueStatus}`" style="display: flex; gap: 14px; flex-wrap: wrap; padding: 2px 0;">
                <span style="font-weight: 600; min-width: 130px;">
                  {{ subName(p, s.projectPath) }}{{ s.queueStatus ? ` (${s.queueStatus === 'waiting' ? 'bekleyen' : 'fuzzy'})` : '' }}
                </span>
                <span>Güncel: {{ known(s.current) }}</span>
                <span>Bekleyen: {{ count(s.waiting) }}</span>
                <span>Fuzzy: {{ count(s.fuzzy) }}</span>
                <span>Çevrilmemiş: {{ known(s.untranslated) }}</span>
                <span class="status-pill" :class="statusClass(s.status)">{{ SUB_LABELS[s.status] ?? s.status }}</span>
              </div>
            </td>
          </tr>
        </template>
        <tr v-if="view.projects.length === 0">
          <td :colspan="columns" style="padding: 10px 8px; color: var(--text-muted);">
            {{ view.run.status === 'running' && !filter ? 'Projeler taranıyor…' : 'Bu durumda proje yok.' }}
          </td>
        </tr>
      </tbody>
    </table>
    </div>
    <Pager :page="page" :total="view.total" :page-size="PAGE_SIZE" :busy="loading" noun="proje" @go="go" />
  </div>
</template>

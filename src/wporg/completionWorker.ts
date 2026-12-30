import { randomUUID } from 'node:crypto';
import type { Db } from '../db/open.ts';
import { getAppSetting, setAppSetting } from '../db/appSettings.ts';
import { listAiAgents } from '../db/aiSettings.ts';
import { logMessage } from '../db/logs.ts';
import { badRequest, conflict, inBatches } from '../server/errors.ts';
import { addProject, bulkApprove, removeProject } from '../server/projects.ts';
import {
  isTranslating,
  startTranslation,
  stopTranslation,
  translateProgress,
  whenTranslationSettled,
  type Engine,
} from '../server/translate.ts';
import type { TranslationProvider } from '../translate/types.ts';
import { errorText } from './queueActions.ts';
import { publishProjectToWporg, RateLimitedBeforePost } from './publish.ts';
import { RateLimited } from './fetch.ts';
import { exportProject } from '../project/export.ts';
import { parsePo } from '../po/parse.ts';
import { exportUrl } from './project.ts';
import {
  COMPLETION_KEY_PATTERN,
  DEFAULT_REQUEST_PAUSE_MS,
  MAX_LIST_PAGES,
  chooseSubProjects,
  fetchPublicPage,
  localePageUrl,
  parseSubProjects,
  scanCompletionCandidates,
  scopeFamily,
  scopePages,
  sleep,
  type CompletionCard,
  type CompletionFamily,
  type CompletionScanOptions,
  type CompletionScope,
} from './completionScan.ts';
import { createRateLimitGuard, RateLimitHalt, type RateLimitGuard } from './rateLimit.ts';
import { RefusedError, fetchQueuePage, resolveWporgUrl, setTranslationStatus, type QueueRow } from './reviewer.ts';
import { parseProjectUrl } from './project.ts';
import { resolvePendingSubmissions } from '../server/resolvePending.ts';
import { ModelError } from '../server/errors.ts';
import { saveUnit } from '../server/review.ts';
import { sameTranslation } from '../text/wording.ts';
import { checkTranslation } from '../quality/check.ts';
import {
  finishProject,
  finishRun,
  getRun,
  isResumable,
  lockedSubPaths,
  markUploadSending,
  progressWriter,
  recordSent,
  reopenRun,
  replaceRun,
  setSub,
  setSubCounts,
  startProject,
  storedProjects,
  type ProgressWriter,
  type StoredProject,
  type SubRef,
} from '../db/pipeline.ts';
import { resumeEngine, type ResumeConfig } from './resume.ts';

/**
 * What happens to the results of a sub-project whose translation run reported a
 * failed chunk (the model could not be reached, a request timed out).
 *
 * OWNER POLICY, kept in this one place so it can be changed: `false` sends
 * nothing from that sub-project (the AI memory keeps the answers, so a re-run is
 * cheap); `true` would first send whatever the run did manage to translate. The
 * run stops with one error either way.
 */
const SEND_PARTIAL_RESULTS_ON_ERROR = false;

const unitKey = (unit: { msgctxt?: string | null | undefined; msgid: string; msgidPlural?: string | null | undefined }): string =>
  JSON.stringify([unit.msgctxt ?? '', unit.msgid, unit.msgidPlural ?? '']);

const pendingQueueUrl = (projectPath: string, status: 'waiting' | 'fuzzy'): string => {
  const url = resolveWporgUrl(`/projects/${projectPath}/tr/default/?filters%5Btranslated%5D=yes&filters%5Bstatus%5D=${status}`);
  if (!url) throw new Error('Bekleyen kuyruk adresi translate.wordpress.org dışında.');
  return url;
};

export interface CompletionConfig {
  /** Project keys from the last scan (`wp-plugins/slug`). Absent: every selectable card of that scan. */
  targets?: string[] | undefined;
  engine?: Engine | undefined;
  model?: string | undefined;
  /** Pause between requests to translate.wordpress.org. */
  pauseMs?: number | undefined;
  /** First wait after a 429 (tests shorten it). */
  backoffMs?: number | undefined;
  /** Wait after a rate-limited step before it is retried once (default 90 s). */
  cooldownMs?: number | undefined;
}

const ENGINE_IDS: readonly string[] = ['opencode', 'agy', 'claude', 'codex'];
const MAX_TARGETS = 5000;
/** The only keys a request may carry; anything else is refused, not ignored. */
const CONFIG_KEYS: readonly string[] = ['targets', 'engine', 'model', 'pauseMs', 'backoffMs', 'cooldownMs'];

/** Check an untrusted start request. Nothing is coerced and unknown keys are refused. Throws a Turkish message for the 400 answer. */
export function parseCompletionConfig(body: unknown): CompletionConfig {
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest('İstek gövdesi bir nesne olmalı.');
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!CONFIG_KEYS.includes(key)) throw badRequest(`Bilinmeyen alan: "${key}". Beklenen: ${CONFIG_KEYS.join(', ')}.`);
  }
  const config: CompletionConfig = {};

  if (input.engine !== undefined) {
    if (typeof input.engine !== 'string' || !ENGINE_IDS.includes(input.engine)) {
      throw badRequest(`Bilinmeyen engine; beklenen: ${ENGINE_IDS.join(', ')}.`);
    }
    config.engine = input.engine as Engine;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string') throw badRequest('model bir metin olmalı.');
    config.model = input.model;
  }
  if (input.targets !== undefined) {
    const list = input.targets;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TARGETS) {
      throw badRequest(`targets, 1 ile ${MAX_TARGETS} arasında proje yolu içeren bir dizi olmalı.`);
    }
    for (const item of list) {
      if (typeof item !== 'string' || !COMPLETION_KEY_PATTERN.test(item)) {
        throw badRequest('targets yalnızca "wp-plugins/slug" veya "wp-themes/slug" biçiminde yollar içerebilir.');
      }
    }
    config.targets = [...new Set(list as string[])];
  }
  for (const key of ['pauseMs', 'backoffMs', 'cooldownMs'] as const) {
    if (input[key] === undefined) continue;
    const value = input[key];
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      throw badRequest(`${key} negatif olmayan bir sayı olmalı.`);
    }
    config[key] = value;
  }
  return config;
}

export interface CompletionLog {
  time: string;
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

/** The list scan, which runs in the background: one request per plugin takes minutes. */
export interface CompletionScanState {
  /** Changes with every scan; empty before the first one. */
  id: string;
  running: boolean;
  family: CompletionScope;
  /** The family whose list is being read, and the page of it. */
  pageFamily: CompletionFamily;
  page: number;
  pages: number;
  /** Plugin locale pages read. */
  checked: number;
  found: number;
  /** Plugin locale pages to read, when known up front (`top-plugin`). */
  total?: number | undefined;
  error?: string | undefined;
  cancelled: boolean;
  /** Ended successfully: the list can be read. */
  finished: boolean;
}

const idleScan = (): CompletionScanState => ({
  id: '',
  running: false,
  family: 'all',
  pageFamily: 'plugin',
  page: 0,
  pages: MAX_LIST_PAGES,
  checked: 0,
  found: 0,
  cancelled: false,
  finished: false,
});

export interface CompletionState {
  scan: CompletionScanState;
  running: boolean;
  /** `stopping`: a stop was asked for and the run is still unwinding (cleanup, a request in flight). */
  phase: 'idle' | 'working' | 'stopping' | 'done' | 'stopped' | 'error';
  projectsTotal: number;
  projectsCompleted: number;
  currentProject: { name: string; url: string } | null;
  currentStep: string;
  /** Units of the active sub-project: handled so far / to handle. */
  unitsDone: number;
  unitsTotal: number;
  /** Strings sent to translate.wordpress.org as current. */
  sent: number;
  /** Strings that stayed untranslated (blocked by a quality check, or unanswered) and were not sent. */
  leftEmpty: number;
  /** Strings that were translated upstream while the run worked, so were not sent. */
  droppedUpstream: number;
  skippedProjects: number;
  failedProjects: number;
  logs: CompletionLog[];
  error?: string | undefined;
  runId: string;
  engine: string;
  model: string;
}

const MAX_LOGS = 500;

/** Local date and time, Turkish style: 26.11.2026 14:03:07. */
function nowTime(): string {
  const d = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

const idleState = (): CompletionState => ({
  scan: idleScan(),
  running: false,
  phase: 'idle',
  projectsTotal: 0,
  projectsCompleted: 0,
  currentProject: null,
  currentStep: '',
  unitsDone: 0,
  unitsTotal: 0,
  sent: 0,
  leftEmpty: 0,
  droppedUpstream: 0,
  skippedProjects: 0,
  failedProjects: 0,
  logs: [],
  runId: '',
  engine: '',
  model: '',
});

/** How often the manager reads the translation run's progress while it waits. */
const PROGRESS_POLL_MS = 200;

/** Tag names the owner's database carries for each family (looked up, never created). */
const TAG_NAME: Record<CompletionFamily, string> = { plugin: 'plugin', theme: 'theme' };

interface Run {
  id: string;
  db: Db;
  state: CompletionState;
  controller: AbortController;
  engine: Engine;
  model: string | undefined;
  cards: CompletionCard[];
  tagIds: Record<CompletionFamily, number | undefined>;
  config: CompletionConfig;
  provider: TranslationProvider | undefined;
  /** The local project a translation run is working on right now. */
  activeProjectId: number | null;
  halted: boolean;
  /** The 429 policy of this run. */
  guard: RateLimitGuard;
  settled: boolean;
  done: Promise<void>;
  /** Progress writes (never fail the run). */
  save: ProgressWriter;
  /** The persisted project row of each card, by project path. */
  rows: Map<string, number>;
  /** The last line logged for the card at hand: its note in "İşlemdeki Projeler". */
  note: string | null;
}

/** What a completion run stores to be resumed with. Never the cookie or a nonce. */
const storedConfig = (engine: Engine, model: string | undefined, config: CompletionConfig): Record<string, unknown> => ({
  engine,
  model: model ?? '',
  ...(config.pauseMs !== undefined ? { pauseMs: config.pauseMs } : {}),
  ...(config.backoffMs !== undefined ? { backoffMs: config.backoffMs } : {}),
  ...(config.cooldownMs !== undefined ? { cooldownMs: config.cooldownMs } : {}),
});

const cardFromRow = (row: StoredProject): CompletionCard => ({
  family: row.family as CompletionFamily,
  slug: row.slug,
  name: row.name,
  projectPath: row.projectPath,
  url: row.url,
  percent: row.percent ?? 0,
  effectivePercent: row.effectivePercent ?? row.percent ?? 0,
  remaining: row.remaining ?? 0,
  waiting: row.waiting ?? 0,
  selectable: true,
  ...(row.side ? { measuredOn: row.side } : {}),
  ...(row.readExports ? { readExports: true } : {}),
});

/** How a sub-project's strings stand in the local copy that was just imported. */
const localCounts = (db: Db, projectId: number) =>
  db
    .prepare(
      `SELECT count(*) - ifnull(sum(suggestion IS NOT NULL OR state = 'untranslated'), 0) AS current,
              ifnull(sum(suggestion IS 'waiting'), 0) AS waiting,
              ifnull(sum(suggestion IS 'fuzzy'), 0) AS fuzzy,
              ifnull(sum(suggestion IS NULL AND state = 'untranslated'), 0) AS untranslated
         FROM translation_units WHERE project_id = ?`,
    )
    .get(projectId) as { current: number; waiting: number; fuzzy: number; untranslated: number };

/** The progress record cannot be written, so nothing may be sent: the run stops rather than spend quota on work it must hold back. */
class NotRecordedHalt extends Error {
  constructor(cause?: unknown) {
    super(`Gönderim durumu kaydedilemedi${cause ? ` (${errorText(cause)})` : ''}; bu adım gönderilmedi. Çalışma durduruldu.`, { cause });
    this.name = 'NotRecordedHalt';
  }
}

/** Failures that end the whole run, not just the sub-project they happened in. */
const isHalt = (err: unknown): err is Error => err instanceof RateLimitHalt || err instanceof NotRecordedHalt;

/** Writes `sending` for a send that cannot be recalled; throws, keeping it back, when it cannot. */
function requireRecorded(db: Db, ref: SubRef | undefined): void {
  if (!ref) throw new NotRecordedHalt();
  try {
    markUploadSending(db, ref);
  } catch (err: unknown) {
    throw new NotRecordedHalt(err);
  }
}

/** Throttle for the progress written while a translation run works. */
const WORK_WRITE_MS = 1000;

type PendingSnapshot = {
  id: number;
  msgctxt: string | null;
  msgid: string;
  msgidPlural: string | null;
  translation: string;
  translationPlural: string | null;
  suggestion: 'waiting' | 'fuzzy';
};

const TEMP_KEY = 'completion_temp_projects';

interface TempProject {
  id: number;
  translateUrl: string;
  token: string;
}

function ownsProject(db: Db, project: TempProject): boolean {
  return Boolean(db.prepare(`
    SELECT 1 FROM completion_project_owners o
    JOIN projects p ON p.id = o.project_id
    WHERE o.project_id = ? AND o.token = ? AND p.translate_url = ?
  `).get(project.id, project.token, project.translateUrl));
}

function requireOwnedProject(db: Db, project: TempProject): void {
  if (!ownsProject(db, project)) {
    throw new Error('Geçici proje silindi veya değiştirildi; işlem durduruldu.');
  }
}

function readTemp(db: Db): TempProject[] {
  try {
    const parsed: unknown = JSON.parse(getAppSetting(db, TEMP_KEY) ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((t): t is TempProject => typeof t?.id === 'number' && typeof t?.translateUrl === 'string' && typeof t?.token === 'string' && t.token.length > 0)
      : [];
  } catch {
    return [];
  }
}

const writeTemp = (db: Db, list: TempProject[]): void => setAppSetting(db, TEMP_KEY, JSON.stringify(list));

/** Records a project this run created, synchronously, so a crash cannot lose track of it. */
const recordTemp = (db: Db, project: TempProject): void => {
  db.transaction(() => {
    db.prepare(`INSERT INTO completion_project_owners (project_id, token) VALUES (?, ?)`).run(project.id, project.token);
    writeTemp(db, [...readTemp(db), project]);
  })();
};
const forgetTemp = (db: Db, project: TempProject): void =>
  writeTemp(db, readTemp(db).filter((t) => t.id !== project.id || t.token !== project.token));

/**
 * Deletes the temporary projects an earlier run recorded and never got to delete
 * (a crash, a quit). Only projects with a matching ownership token are deleted.
 * Old records without a token cannot establish ownership and are discarded.
 */
export function sweepTemporaryProjects(db: Db): number {
  const recorded = readTemp(db);
  if (recorded.length === 0) {
    writeTemp(db, []);
    return 0;
  }
  let deleted = 0;
  const kept: TempProject[] = [];
  for (const entry of recorded) {
    try {
      if (ownsProject(db, entry)) {
        removeProject(db, entry.id);
        deleted += 1;
      }
    } catch {
      kept.push(entry);
    }
  }
  writeTemp(db, kept);
  if (deleted > 0) {
    logMessage(db, {
      level: 'warn',
      category: 'completion',
      message: `Önceki bir çalışmadan kalan ${deleted} geçici proje silindi.`,
      details: { projects: recorded },
    });
  }
  return deleted;
}

/** How one card ended. `halt` ends the whole run. */
type Outcome = { kind: 'completed' | 'skipped' | 'failed' | 'stopped' } | { kind: 'halt'; message: string; details?: unknown };

class CompletionWorkerManager {
  private current: Run | null = null;
  private scanned = new Map<string, CompletionCard>();

  private scan: CompletionScanState = idleScan();
  private scanController: AbortController | null = null;
  private scanDone: Promise<void> = Promise.resolve();

  /**
   * Start reading the list in the background. A new scan forgets the previous
   * list at once; only a scan that ends successfully puts one back.
   */
  startScan(db: Db, options: Pick<CompletionScanOptions, 'family' | 'pauseMs' | 'backoffMs'>): CompletionScanState {
    if (this.scan.running) throw badRequest('Bir tarama zaten sürüyor.');
    if (this.current?.state.running) throw badRequest('Tamamlama çalışırken liste yenilenemez.');

    const controller = new AbortController();
    const scan: CompletionScanState = {
      ...idleScan(),
      id: randomUUID(),
      running: true,
      family: options.family,
      pageFamily: scopeFamily(options.family),
      pages: scopePages(options.family),
    };
    this.scan = scan;
    this.scanController = controller;
    this.scanned.clear();
    this.scanDone = this.runScan(db, scan, controller.signal, options)
      .catch(() => undefined) // `runScan` handles everything itself; nothing may reach Node as unhandled
      .finally(() => {
        scan.running = false;
      });
    return this.getScanState();
  }

  private async runScan(
    db: Db,
    scan: CompletionScanState,
    signal: AbortSignal,
    options: Pick<CompletionScanOptions, 'family' | 'pauseMs' | 'backoffMs'>,
  ): Promise<void> {
    try {
      const cards = await scanCompletionCandidates({
        ...options,
        signal,
        onLog: (level, message) => logMessage(db, { level, category: 'completion', message }),
        onProgress: ({ family, ...progress }) => Object.assign(scan, { pageFamily: family, ...progress }),
      });
      if (signal.aborted) {
        scan.cancelled = true;
        return;
      }
      this.setScan(cards);
      scan.found = cards.length;
      scan.finished = true;
    } catch (err: unknown) {
      if (signal.aborted) {
        scan.cancelled = true;
        return;
      }
      scan.error = errorText(err);
      logMessage(db, { level: 'error', category: 'completion', message: `Proje listesi getirilemedi: ${scan.error}` });
    }
  }

  /** Ask the running scan to end. False when there was none. */
  stopScan(): boolean {
    if (!this.scan.running) return false;
    this.scanController?.abort();
    return true;
  }

  getScanState(): CompletionScanState {
    return { ...this.scan };
  }

  whenScanIdle(): Promise<void> {
    return this.scanDone;
  }

  /** The list of the latest successful scan, in its order. */
  getList(): { scanId: string; family: CompletionScope; projects: CompletionCard[] } {
    return { scanId: this.scan.id, family: this.scan.family, projects: [...this.scanned.values()] };
  }

  /** The result of the latest scan; a start takes its cards from here, never from the client. */
  setScan(cards: readonly CompletionCard[]): void {
    this.scanned = new Map(cards.map((card) => [card.projectPath, card]));
  }

  getState(): CompletionState {
    const state = this.current?.state ?? idleState();
    return { ...state, scan: this.getScanState(), logs: [...state.logs] };
  }

  whenIdle(): Promise<void> {
    return this.current ? this.current.done : Promise.resolve();
  }

  private log(run: Run, level: CompletionLog['level'], text: string, details?: unknown): void {
    const logs = run.state.logs;
    logs.push({ time: nowTime(), level, text });
    run.note = text;
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);

    const dbLevel = level === 'success' || level === 'info' ? 'info' : level;
    const withRun = details && typeof details === 'object' ? { runId: run.id, ...details } : { runId: run.id };
    logMessage(run.db, { level: dbLevel, category: 'completion', message: text, details: withRun });
  }

  stop(): CompletionState {
    const run = this.current;
    if (run && run.state.running && run.state.phase !== 'stopping') {
      if (!run.controller.signal.aborted) {
        run.controller.abort();
        this.log(run, 'warn', 'İşlem durduruluyor.');
        if (run.activeProjectId !== null) stopTranslation(run.activeProjectId);
      }
      // Still running until the loop has unwound (a request may be in flight and the
      // temporary projects are deleted); `execute` writes `stopped` when it is done.
      run.state.phase = 'stopping';
    }
    return this.getState();
  }

  /** True until the latest run has fully unwound. */
  isActive(): boolean {
    return Boolean(this.current && !this.current.settled);
  }

  /** Refuses while anything that would conflict with a run is going. */
  private requireIdle(): void {
    if (this.current && !this.current.settled) {
      throw conflict(
        this.current.state.running
          ? 'Proje tamamlayıcı zaten çalışıyor.'
          : 'Önceki tamamlama işlemi henüz sonlanıyor; birkaç saniye sonra yeniden deneyin.',
      );
    }
    if (this.scan.running) {
      throw conflict('Proje listesi getiriliyor; bitmesini bekleyin ya da durdurun, sonra tekrar deneyin.');
    }
    if (isTranslating()) {
      throw conflict('Bir çeviri çalışması sürüyor; bitmesini bekleyin ya da durdurun, sonra tekrar deneyin.');
    }
  }

  private tagIds(db: Db, cards: readonly CompletionCard[]): Record<CompletionFamily, number | undefined> {
    // The tags are looked up, never guessed or created: a missing one is the owner's to fix.
    const tagIds: Record<CompletionFamily, number | undefined> = { plugin: undefined, theme: undefined };
    for (const family of new Set(cards.map((c) => c.family))) {
      const row = db.prepare(`SELECT id FROM tags WHERE name = ? COLLATE NOCASE`).get(TAG_NAME[family]) as
        | { id: number }
        | undefined;
      if (!row) {
        throw badRequest(
          `"${TAG_NAME[family]}" adlı etiket bulunamadı. Etiketler & Üslup ekranından bu adla bir etiket oluşturun; proje tamamlayıcı etiket uydurmaz veya kendisi oluşturmaz.`,
        );
      }
      tagIds[family] = row.id;
    }
    if (!getAppSetting(db, 'wporg_cookie')?.trim()) {
      throw badRequest('WordPress.org oturum çerezi bulunamadı. Lütfen önce Ayarlar sekmesinden çerezinizi kaydedin.');
    }
    return tagIds;
  }

  start(db: Db, config: CompletionConfig = {}, provider?: TranslationProvider): CompletionState {
    this.requireIdle();

    if (this.scanned.size === 0) throw badRequest('Önce projeleri getirin.');
    // The client names its projects explicitly; "no targets" never means "everything".
    if (!config.targets) throw badRequest('targets zorunlu: tamamlanacak projeleri açıkça belirtin.');
    const cards: CompletionCard[] = config.targets.map((key) => {
      const card = this.scanned.get(key);
      if (!card) throw badRequest(`"${key}" son getirilen listede yok. Projeleri yeniden getirin.`);
      if (!card.selectable) throw badRequest(`"${key}" seçilemez: ${card.reason ?? 'uygun değil'}.`);
      return card;
    });

    const tagIds = this.tagIds(db, cards);

    const agents = listAiAgents(db);
    if (config.engine && !agents.some((a) => a.id === config.engine && a.enabled)) {
      throw badRequest(`"${config.engine}" etkin bir yapay zekâ aracı değil. Genel Ayarlar sekmesinden etkinleştirin.`);
    }
    let engine = config.engine;
    let model = config.model?.trim() || undefined;
    if (!engine) {
      const active = agents.find((a) => a.enabled);
      if (!active) {
        throw badRequest('Etkin bir yapay zekâ aracı yok. Lütfen Genel Ayarlar sekmesinden en az bir aracı etkinleştirin.');
      }
      engine = active.id as Engine;
      model = model ?? (active.model.trim() || active.defaultModel.trim() || undefined);
    } else if (!model) {
      const chosen = agents.find((a) => a.id === engine);
      model = chosen?.model.trim() || chosen?.defaultModel.trim() || undefined;
    }

    return this.launch({ db, id: randomUUID(), engine, model, cards, tagIds, config, provider, resumed: false });
  }

  /**
   * Take up the stored run again: its unfinished and failed projects, rebuilt
   * from the persisted cards. `requested` may name another tool; every other
   * option is the stored one.
   */
  resume(db: Db, requested: ResumeConfig = {}, provider?: TranslationProvider): CompletionState {
    this.requireIdle();
    const stored = getRun(db, 'completion');
    const projects = stored && stored.status !== 'running' ? storedProjects(db, stored.id) : [];
    const cards = projects.filter((p) => isResumable(p.status)).map(cardFromRow);
    if (!stored || cards.length === 0) throw badRequest('Sürdürülecek bir tamamlama çalışması yok.');
    const tagIds = this.tagIds(db, cards);
    const { engine, model } = resumeEngine(db, stored.config, requested);
    const timing: CompletionConfig = {};
    for (const key of ['pauseMs', 'backoffMs', 'cooldownMs'] as const) {
      const value = stored.config[key];
      if (typeof value === 'number') timing[key] = value;
    }
    return this.launch({ db, id: stored.id, engine, model, cards, tagIds, config: timing, provider, resumed: true });
  }

  private launch(input: {
    db: Db;
    id: string;
    engine: Engine;
    model: string | undefined;
    cards: CompletionCard[];
    tagIds: Record<CompletionFamily, number | undefined>;
    config: CompletionConfig;
    provider: TranslationProvider | undefined;
    resumed: boolean;
  }): CompletionState {
    const { db, id, engine, model, cards, config, resumed } = input;
    // Anything an earlier run (or a crash) left behind goes first.
    const swept = sweepTemporaryProjects(db);
    const controller = new AbortController();
    const save = progressWriter(db, 'completion', id);
    const run: Run = {
      id,
      db,
      controller,
      engine,
      model,
      cards,
      tagIds: input.tagIds,
      config,
      provider: input.provider,
      activeProjectId: null,
      halted: false,
      guard: createRateLimitGuard({
        signal: controller.signal,
        cooldownMs: config.cooldownMs,
        onWait: (text) => this.log(run, 'warn', text),
      }),
      settled: false,
      done: Promise.resolve(),
      save,
      rows: new Map(),
      note: null,
      state: {
        ...idleState(),
        running: true,
        phase: 'working',
        projectsTotal: cards.length,
        engine,
        model: model ?? '',
      },
    };
    run.state.runId = run.id;
    // Without its record nothing could be sent, so the run does not begin at all.
    try {
      if (resumed) {
        reopenRun(db, id, storedConfig(engine, model, config));
      } else {
        replaceRun(db, {
          id,
          kind: 'completion',
          config: storedConfig(engine, model, config),
          projects: cards.map((card) => ({ ...card, side: card.measuredOn })),
        });
      }
    } catch (err: unknown) {
      throw new Error(`Çalışma kaydı yazılamadı; çalışma başlatılmadı: ${errorText(err)}`);
    }
    this.current = run;

    save(() => {
      const projects = storedProjects(db, id);
      for (const project of projects) run.rows.set(project.projectPath, project.id);
      if (!resumed) return;
      // The counters carry on from what is stored.
      const sums = db
        .prepare(
          `SELECT ifnull(sum(s.sent), 0) AS sent,
                  -- Sub-projects and projects a resume does not take up again.
                  ifnull(sum(CASE WHEN s.status IN ('sent','unverified') OR p.status IN ('done','skipped','unverified')
                                  THEN s.left_count END), 0) AS leftEmpty,
                  ifnull(sum(CASE WHEN s.status IN ('sent','unverified') OR p.status IN ('done','skipped','unverified')
                                  THEN s.dropped END), 0) AS dropped
             FROM pipeline_subprojects s JOIN pipeline_projects p ON p.id = s.project_id
            WHERE p.run_id = ?`,
        )
        .get(id) as { sent: number; leftEmpty: number; dropped: number };
      Object.assign(run.state, {
        sent: sums.sent,
        leftEmpty: sums.leftEmpty,
        droppedUpstream: sums.dropped,
        projectsTotal: projects.length,
        projectsCompleted: projects.length - cards.length,
        skippedProjects: projects.filter((p) => p.status === 'skipped').length,
      });
    });
    // Already in system_logs (one warn from the sweep); shown in the run's own flow too.
    if (swept > 0) run.state.logs.push({ time: nowTime(), level: 'warn', text: `Önceki bir çalışmadan kalan ${swept} geçici proje silindi.` });

    this.log(
      run,
      'info',
      `Proje tamamlayıcı ${resumed ? 'kaldığı yerden sürdürülüyor' : 'başlatıldı'}: ${cards.length} proje (${engine}/${model ?? 'varsayılan model'}).`,
    );

    run.done = this.execute(run)
      .catch(() => undefined) // `execute` handles everything itself; nothing may reach Node as unhandled
      .finally(() => {
        const { phase, error } = run.state;
        save(() => finishRun(db, id, phase === 'done' ? 'done' : phase === 'stopped' ? 'stopped' : 'error', error ?? null));
        run.settled = true;
      });
    return this.getState();
  }

  private halt(run: Run, message: string, details?: unknown): void {
    run.halted = true;
    run.state.phase = 'error';
    run.state.running = false;
    run.state.error = message;
    this.log(run, 'error', message, details);
  }

  /** Whatever happens inside, the run ends with `running = false` and a final phase. */
  private async execute(run: Run): Promise<void> {
    try {
      await this.executeLoop(run);
    } catch (err: unknown) {
      // Reached only when even the handlers inside failed (a throwing log or DB write).
      run.halted = true;
      run.state.error ??= `Beklenmeyen hata: ${errorText(err)}`;
    } finally {
      const { state } = run;
      if (state.running || state.phase === 'working' || state.phase === 'stopping') {
        state.running = false;
        state.currentStep = '';
        state.phase = run.controller.signal.aborted ? 'stopped' : 'error';
        state.error ??= state.phase === 'error' ? 'Çalışma beklenmedik biçimde sona erdi.' : undefined;
      }
    }
  }

  private async executeLoop(run: Run): Promise<void> {
    const { state } = run;
    const signal = run.controller.signal;
    const pauseMs = run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS;

    try {
      for (const [index, card] of run.cards.entries()) {
        if (signal.aborted || run.halted) break;
        if (index > 0) await sleep(pauseMs, signal);

        state.currentProject = { name: card.name, url: card.url };
        state.currentStep = 'Başlıyor';
        state.unitsDone = 0;
        state.unitsTotal = 0;
        const measuredOn = card.measuredOn ? ` (${card.measuredOn})` : '';
        this.log(run, 'info', `Proje: ${card.name} (${card.projectPath}), %${Math.floor(card.effectivePercent)}${measuredOn}, ${card.remaining} çevrilmemiş.`);

        const row = run.rows.get(card.projectPath);
        run.note = null;
        if (row !== undefined) run.save(() => startProject(run.db, row));
        const outcome = await this.processCard(run, card);
        if (row !== undefined) {
          run.save(() => {
            const status = finishProject(run.db, row, outcome.kind, outcome.kind === 'halt' ? outcome.message : run.note);
            if (status === 'unverified') {
              this.log(run, 'warn', `${card.slug}: doğrulanamayan bir gönderim var; translate.wordpress.org üzerinde kontrol edin.`, {
                project: card.projectPath,
              });
            }
          });
        }
        if (outcome.kind === 'halt') {
          this.halt(run, outcome.message, outcome.details);
          return;
        }
        if (outcome.kind === 'stopped') break;
        if (outcome.kind === 'skipped') state.skippedProjects++;
        if (outcome.kind === 'failed') state.failedProjects++;
        state.projectsCompleted++;
      }

      if (!signal.aborted && !run.halted) {
        state.phase = 'done';
        state.running = false;
        state.currentStep = '';
        this.log(
          run,
          'success',
          `Tamamlandı: ${state.projectsCompleted} proje işlendi; ${state.sent} dizge gönderildi, ${state.leftEmpty} dizge boş bırakıldı, ${state.skippedProjects} proje atlandı, ${state.failedProjects} proje başarısız.`,
        );
      }
    } catch (err: unknown) {
      if (!signal.aborted && !run.halted) {
        this.halt(run, `Beklenmeyen hata: ${errorText(err)}`);
      }
    } finally {
      if (signal.aborted) {
        state.phase = 'stopped';
        state.running = false;
        state.currentStep = '';
        this.log(run, 'warn', 'İşlem durduruldu.');
      }
    }
  }

  private subRef(run: Run, card: CompletionCard, path: string): SubRef | undefined {
    const projectId = run.rows.get(card.projectPath);
    return projectId === undefined ? undefined : { projectId, path };
  }

  /** Import, translate, approve, send and clean up one card. Never leaves a project this run created behind. */
  private async processCard(run: Run, card: CompletionCard): Promise<Outcome> {
    const { db, state } = run;
    const signal = run.controller.signal;
    const pauseMs = run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS;
    const tagId = run.tagIds[card.family]!;
    /** Local projects this run created: the only ones it may delete. */
    const created: (TempProject & { label: string })[] = [];
    const row = run.rows.get(card.projectPath);

    try {
      // Sub-projects an earlier part of this run already sent, or may have sent.
      // Not a progress write: when it cannot be read the card fails, it never reads as "none".
      const locked = row === undefined ? new Set<string>() : lockedSubPaths(db, row);

      // 1. Which sub-projects.
      let targets: { label: string; projectPath: string }[];
      if (card.family === 'plugin') {
        state.currentStep = 'Alt projeler okunuyor';
        // Decided by the scan; never re-decided here.
        const side = card.measuredOn;
        const pageUrl = resolveWporgUrl(localePageUrl('plugin', card.slug));
        if (!pageUrl || !side) {
          this.log(run, 'warn', `${card.slug}: ${side ? 'adres translate.wordpress.org dışında' : 'listede stable/dev tarafı yok'}, atlandı.`);
          return { kind: 'skipped' };
        }
        const html = await run.guard(`${card.slug}`, () => fetchPublicPage(pageUrl, { signal, backoffMs: run.config.backoffMs }));
        const chosen = chooseSubProjects(parseSubProjects(html, card.slug), side);
        if (chosen.length === 0) {
          this.log(run, 'warn', `${card.slug}: alt proje tablosu okunamadı, atlandı.`);
          return { kind: 'skipped' };
        }
        let pending = chosen.filter((s) => s.untranslated > 0 || s.waiting + s.fuzzy > 0);
        // The table lagged behind the list card at scan time: the exports are the truth.
        if (card.readExports) {
          this.log(
            run,
            'warn',
            `${card.slug}: alt proje tablosunda boş görünen satır var, tablo güncel olmayabilir; ${side} alt projeleri güncel aktarımlardan belirleniyor.`,
          );
          pending = [];
          for (const sub of chosen) {
            if (signal.aborted) return { kind: 'stopped' };
            const path = `wp-plugins/${card.slug}/${sub.kind}`;
            if (locked.has(path)) continue;
            await sleep(pauseMs, signal);
            const po = await run.guard(path, () =>
              fetchPublicPage(exportUrl(path, { status: 'untranslated' }), { signal, backoffMs: run.config.backoffMs }),
            );
            if (sub.waiting + sub.fuzzy > 0 || parsePo(po).units.length > 0) pending.push(sub);
          }
        }
        if (row !== undefined) {
          run.save(() => {
            for (const sub of chosen) {
              const path = `wp-plugins/${card.slug}/${sub.kind}`;
              if (locked.has(path)) continue;
              const ref = { projectId: row, path };
              setSubCounts(db, ref, {
                current: sub.translated,
                waiting: sub.waiting,
                fuzzy: sub.fuzzy,
                untranslated: sub.untranslated,
              });
              setSub(db, ref, { status: pending.includes(sub) ? 'queued' : 'skipped' });
            }
          });
        }
        if (pending.length === 0) {
          this.log(run, 'info', `${card.slug}: seçilen alt projelerde çevrilmemiş dizge yok, atlandı.`);
          return { kind: 'skipped' };
        }
        targets = pending.map((s) => ({ label: s.kind, projectPath: `wp-plugins/${card.slug}/${s.kind}` }));
      } else {
        targets = [{ label: 'tema', projectPath: `wp-themes/${card.slug}` }];
        if (row !== undefined && !locked.has(targets[0]!.projectPath)) {
          run.save(() => setSub(db, { projectId: row, path: targets[0]!.projectPath }, { status: 'queued' }));
        }
      }

      const open = targets.filter((t) => !locked.has(t.projectPath));
      if (open.length < targets.length) {
        this.log(run, 'info', `${card.slug}: daha önce gönderilen ya da doğrulanamayan alt projeler yeniden işlenmiyor.`);
        if (open.length === 0) return { kind: 'completed' };
        targets = open;
      }

        // 2. Import all selected sub-projects. Pending submissions are evaluated
        // after import; they no longer cause the whole project to be skipped.
      const imported: (TempProject & { label: string; path: string })[] = [];
      for (const target of targets) {
        if (signal.aborted) return { kind: 'stopped' };
        await sleep(pauseMs, signal);
        const url = resolveWporgUrl(`/projects/${target.projectPath}/tr/default/`);
        if (!url) {
          this.log(run, 'warn', `${target.projectPath}: adres translate.wordpress.org dışında, atlandı.`);
          return { kind: 'skipped' };
        }

        // The same identity `addProject` refuses a duplicate on.
        const ref = parseProjectUrl(url);
        const existing = db
          .prepare(
            `SELECT id FROM projects
              WHERE translate_url = ? OR (project_path = ? AND ifnull(sub_project, '') = ?)`,
          )
          .get(url, ref.projectPath, ref.subProject ?? '') as { id: number } | undefined;
        // Never touch a project the owner already has: it is theirs, not this run's.
        if (existing) {
          this.log(run, 'warn', `${target.projectPath}: bu proje yerelde zaten eklenmiş; dokunulmadı, atlandı.`);
          return { kind: 'skipped' };
        }

        state.currentStep = `İçe aktarılıyor: ${target.label}`;
        let result: Awaited<ReturnType<typeof addProject>>;
        const token = randomUUID();
        try {
          result = await run.guard(target.projectPath, () => addProject(db, url, [tagId], (id) => {
            const project = { id, translateUrl: url, token };
            recordTemp(db, project);
            created.push({ ...project, label: target.projectPath });
          }, signal));
        } catch (err: unknown) {
          if (isHalt(err)) throw err;
          if (signal.aborted) return { kind: 'stopped' };
          if (/zaten eklenmiş/.test(errorText(err))) {
            this.log(run, 'warn', `${target.projectPath}: bu proje yerelde zaten eklenmiş; dokunulmadı, atlandı.`);
            return { kind: 'skipped' };
          }
          this.log(run, 'error', `${target.projectPath} içe aktarılamadı: ${errorText(err)}`, { project: target.projectPath });
          if (row !== undefined) run.save(() => setSub(db, { projectId: row, path: target.projectPath }, { status: 'failed' }));
          return { kind: 'failed' };
        }
        const project = { id: result.projectId, translateUrl: url, token };
        imported.push({ ...project, label: target.label, path: target.projectPath });
        this.log(run, 'info', `${target.projectPath}: ${result.strings} dizge içe aktarıldı.`);
        if (row !== undefined) {
          run.save(() => {
            const ref = { projectId: row, path: target.projectPath };
            setSubCounts(db, ref, localCounts(db, result.projectId));
            setSub(db, ref, { status: 'imported' });
          });
        }

        // Pending submissions are handled with the imported row snapshot below.
      }

      // 3-4. Per sub-project: translate the units that were untranslated, approve and send them.
      for (const sub of imported) {
        if (signal.aborted) return { kind: 'stopped' };
        const outcome = await this.completeSubProject(run, card, sub);
        if (outcome.kind !== 'completed') return outcome;
      }
      return { kind: 'completed' };
    } catch (err: unknown) {
      if (isHalt(err)) return { kind: 'halt', message: err.message };
      if (signal.aborted) return { kind: 'stopped' };
      this.log(run, 'error', `${card.slug}: ${errorText(err)}`, { project: card.projectPath });
      return { kind: 'failed' };
    } finally {
      // 5. Every exit path: delete what this run created, and only that.
      state.currentStep = 'Yerel proje siliniyor';
      for (const project of created) {
        try {
          // Wait for a translation run only when it is one of ours.
          if (ownsProject(db, project) && isTranslating(project.id)) {
            stopTranslation(project.id);
            await whenTranslationSettled();
          }
          if (ownsProject(db, project)) removeProject(db, project.id);
          forgetTemp(db, project);
        } catch (err: unknown) {
          this.log(run, 'error', `${project.label}: yerel proje silinemedi: ${errorText(err)}`, { projectId: project.id });
        }
      }
    }
  }

  private async completeSubProject(
    run: Run,
    card: CompletionCard,
    sub: TempProject & { label: string; path: string },
  ): Promise<Outcome> {
    const { db, state } = run;
    const signal = run.controller.signal;
    const name = `${card.slug}/${sub.label}`;
    requireOwnedProject(db, sub);
    const ref = this.subRef(run, card, sub.path);
    const saveSub = (patch: Parameters<typeof setSub>[2]): void => {
      if (ref) run.save(() => setSub(db, ref, patch));
    };
    saveSub({ status: 'translating' });

    type SnapshotRow = { id: number; msgctxt: string | null; msgid: string; msgidPlural: string | null };
    // Only rows that were open when this sub-project was imported can be sent.
    const snapshot = db
      .prepare(`SELECT id, msgctxt, msgid, msgid_plural AS msgidPlural FROM translation_units WHERE project_id = ? AND state = 'untranslated'`)
      .all(sub.id) as SnapshotRow[];
    const pendingRows = db
      .prepare(
        `SELECT id, msgctxt, msgid, msgid_plural AS msgidPlural, msgstr AS translation,
                msgstr_plural AS translationPlural, suggestion
           FROM translation_units
          WHERE project_id = ? AND state = 'review' AND suggestion IS NOT NULL
            AND msgstr IS NOT NULL AND msgstr <> ''`,
      )
      .all(sub.id) as PendingSnapshot[];
    const pendingOriginal = new Map<number, PendingSnapshot>();

    // Pending/fuzzy submissions are first settled by the same local stores as the
    // queue worker. Exact matches keep the stored wording byte-for-byte (including
    // brand and URL casing); only a non-match reaches AI for a replacement.
    if (pendingRows.length > 0) {
      let resolved: Awaited<ReturnType<typeof resolvePendingSubmissions>>;
      try {
        resolved = await resolvePendingSubmissions(
          db,
          {
            projectPath: sub.path,
            items: pendingRows.map((row) => ({
              id: row.id,
              source: row.msgid,
              ...(row.msgidPlural ? { sourcePlural: row.msgidPlural } : {}),
              ...(row.msgctxt ? { context: row.msgctxt } : {}),
              translation: row.translation,
              ...(row.translationPlural ? { translationPlural: row.translationPlural } : {}),
            })),
          },
          {
            engine: run.engine,
            ...(run.model ? { model: run.model } : {}),
            ...(run.engine === 'opencode' ? { agent: 'wp-translator' } : {}),
            ...(run.provider ? { provider: run.provider } : {}),
            signal,
          },
        );
      } catch (err: unknown) {
        if (signal.aborted) return { kind: 'stopped' };
        if (!(err instanceof ModelError)) throw err;
        // Same rule as a failed translation: nothing from this sub-project is sent.
        return {
          kind: 'halt',
          message: `Çeviri başarısız (${run.engine}/${run.model ?? 'varsayılan model'}): ${err.reason}. Çalışma durduruldu; bu alt projeden hiçbir şey gönderilmedi.`,
          details: { error: err.reason, project: card.projectPath, subProject: sub.label },
        };
      }
      const toPropose = [];
      for (const row of pendingRows) {
        const verdict = resolved.judgements.find((item) => item.id === row.id);
        pendingOriginal.set(row.id, { ...row });
        if (verdict?.verdict === 'exact' || verdict?.verdict === 'agreed') {
          snapshot.push(row);
        } else {
          toPropose.push(row);
        }
      }
      if (toPropose.length > 0) {
        for (const row of toPropose) {
          const proposal = resolved.proposals.get(row.id);
          if (!proposal?.translation) continue;
          saveUnit(
            db,
            row.id,
            {
              msgstr: proposal.translation,
              ...(proposal.translationPlural ? { msgstrPlural: proposal.translationPlural } : {}),
            },
            false,
          );
          snapshot.push(row);
        }
      }
    }
    if (signal.aborted) return { kind: 'stopped' };
    const snapshotIds = snapshot.map((row) => row.id);
    state.unitsDone = 0;
    state.unitsTotal = snapshotIds.length;
    saveSub({ workTotal: snapshotIds.length, workDone: 0 });
    if (snapshotIds.length === 0) {
      saveSub({ status: 'skipped' });
      this.log(run, 'info', `${name}: çevrilmemiş dizge yok.`);
      return { kind: 'completed' };
    }

    // Pending rows already have text. Run the normal fill/model pipeline only for
    // the untranslated part of the snapshot.
    const translationIds = snapshot.filter((row) => !pendingOriginal.has(row.id)).map((row) => row.id);
    let ours = translateProgress();
    if (translationIds.length > 0) {
      // The translation run is a process-wide singleton and would silently hand back
      // another run's progress, so it is checked before and after starting.
      if (isTranslating()) {
        return { kind: 'halt', message: 'Başka bir çeviri çalışması sürdüğü için proje tamamlayıcı durduruldu.' };
      }
      state.currentStep = `Çevriliyor: ${sub.label}`;
      run.activeProjectId = sub.id;
      try {
        startTranslation(db, sub.id, {
          engine: run.engine,
          ...(run.model ? { model: run.model } : {}),
          ...(run.engine === 'opencode' ? { agent: 'wp-translator' } : {}),
          ...(run.provider ? { provider: run.provider } : {}),
          scope: 'selected' as const,
          ids: translationIds,
          stopOnError: true,
        });
        ours = translateProgress();
        if (ours.projectId !== sub.id) {
          return { kind: 'halt', message: 'Çeviri çalışması başlatılamadı: başka bir çalışma sürüyor.' };
        }

        let written = 0;
        while (ours.running) {
          state.unitsDone = Math.min(state.unitsTotal, ours.filledByGlossary + ours.done);
          if (Date.now() - written >= WORK_WRITE_MS) {
            written = Date.now();
            saveSub({ workDone: state.unitsDone });
          }
          if (signal.aborted) stopTranslation(sub.id);
          await sleep(PROGRESS_POLL_MS).catch(() => undefined);
        }
        await whenTranslationSettled();
      } finally {
        run.activeProjectId = null;
      }
    }

    const progress =
      translationIds.length > 0
        ? ours
        : { ...ours, errors: [], filledByGlossary: 0, reused: 0, translated: 0, flagged: 0 };
    state.unitsDone = state.unitsTotal;
    if (signal.aborted) return { kind: 'stopped' };
    requireOwnedProject(db, sub);
    if (progress.errors.length === 0) saveSub({ workDone: snapshotIds.length, status: 'ready' });

    this.log(
      run,
      'info',
      `${name}: Sözlük/Terim Bankası ${progress.filledByGlossary}, AI hafızası ${progress.reused}, model ${progress.translated}, kalite kontrolüne takılan ${progress.flagged}.`,
      { project: card.projectPath, subProject: sub.label },
    );

    if (progress.errors.length > 0) {
      const first = progress.errors[0]!;
      const message = `Çeviri başarısız (${run.engine}/${run.model ?? 'varsayılan model'}): ${first.message}. Çalışma durduruldu${
        SEND_PARTIAL_RESULTS_ON_ERROR ? '' : '; bu alt projeden hiçbir şey gönderilmedi (AI hafızası yanıtları saklıyor, yeniden çalıştırmak ucuzdur)'
      }.`;
      if (SEND_PARTIAL_RESULTS_ON_ERROR) await this.approveAndSend(run, card, sub, snapshotIds, name, pendingOriginal);
      return { kind: 'halt', message, details: { errors: progress.errors, project: card.projectPath } };
    }

    return this.approveAndSend(run, card, sub, snapshotIds, name, pendingOriginal);
  }

  /**
   * Approve pending submissions that were accepted without changing their
   * wording. They have a translation id and status nonce only on the live
   * GlotPress queue, so they must not be sent through the project import form.
   *
   * A missing/changed queue row is deliberately left for the normal upstream
   * re-check to handle; the completion run must never guess a translation id.
   */
  private async approvePendingRows(
    run: Run,
    card: CompletionCard,
    sub: TempProject & { label: string; path: string },
    name: string,
    pending: ReadonlyMap<number, PendingSnapshot>,
    ids: readonly number[],
    /** Records the send before each approval leaves (a throw keeps it back), and notes an unknown outcome. */
    sending: { onSend: () => void; known: () => void; unknown: () => void },
  ): Promise<{ approved: Set<number>; failed: Set<number> }> {
    if (ids.length === 0) return { approved: new Set(), failed: new Set() };
    const cookie = getAppSetting(run.db, 'wporg_cookie');
    if (!cookie || !cookie.trim()) return { approved: new Set(), failed: new Set(ids) };

    const remote: QueueRow[] = [];
    let setStatusUrl: string | undefined;
    for (const status of ['waiting', 'fuzzy'] as const) {
      let pageUrl: string | undefined = pendingQueueUrl(sub.path, status);
      let fetches = 0;
      while (pageUrl && fetches < 500) {
        await sleep(run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS, run.controller.signal);
        const page = await run.guard(`${sub.path}: ${status}`, () =>
          fetchQueuePage(pageUrl!, cookie, run.controller.signal),
        );
        setStatusUrl ??= page.setStatusUrl;
        remote.push(...page.rows);
        pageUrl = page.nextPageUrl;
        fetches += 1;
      }
    }

    const approved = new Set<number>();
    const failed = new Set<number>();
    try {
      for (const id of ids) {
        const original = pending.get(id);
        if (!original || !setStatusUrl) {
          failed.add(id);
          continue;
        }
        const rows = remote.filter(
          (candidate) =>
            candidate.source === original.msgid &&
            (candidate.sourcePlural ?? '') === (original.msgidPlural ?? '') &&
            (candidate.context ?? '') === (original.msgctxt ?? '') &&
            sameTranslation(candidate, original),
        );
        const uniqueRows = [...new Map(rows.map((row) => [row.translationId, row])).values()];
        const nonce = uniqueRows.length === 1 ? uniqueRows[0]!.approveNonce : undefined;
        if (uniqueRows.length !== 1 || !nonce) {
          failed.add(id);
          continue;
        }
        const row = uniqueRows[0]!;
        await sleep(run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS, run.controller.signal);
        /** True while a POST that left could have been applied. */
        let inFlight = false;
        try {
          await run.guard(`${sub.path}: onay`, async () => {
            try {
              return await setTranslationStatus(
                setStatusUrl!, row.translationId, 'current', nonce, cookie, run.controller.signal,
                () => {
                  sending.onSend();
                  inFlight = true;
                },
              );
            } catch (err: unknown) {
              // A 429 or a clear refusal applied nothing.
              if (err instanceof RateLimited || err instanceof RefusedError) {
                inFlight = false;
                sending.known();
              }
              throw err;
            }
          });
          approved.add(id);
          sending.known();
          // Counted as it happens: the site has it, however this run ends.
          run.state.sent += 1;
          const ref = this.subRef(run, card, sub.path);
          if (ref) {
            const kind = original.suggestion;
            run.save(() => recordSent(run.db, ref, { untranslated: 0, waiting: 0, fuzzy: 0, [kind]: 1 }));
          }
        } catch (err: unknown) {
          if (inFlight) sending.unknown();
          if (isHalt(err)) throw err;
          if (run.controller.signal.aborted) throw err;
          failed.add(id);
        }
      }
    } finally {
      // Also on a halt or a stop partway through: these are current on the site.
      if (approved.size > 0) {
        this.log(run, 'success', `${name}: ${approved.size} bekleyen/fuzzy çeviri doğrudan onaylandı.`, {
          project: card.projectPath,
          subProject: sub.label,
          approvedPending: approved.size,
        });
      }
    }
    return { approved, failed };
  }

  /**
   * Say why each blocked string is not sent. The temporary project is deleted
   * afterwards, so this is the only place the reason and the text survive.
   */
  private logBlocked(
    run: Run,
    card: CompletionCard,
    sub: TempProject & { label: string },
    snapshot: readonly number[],
    name: string,
  ): void {
    for (const batch of inBatches(snapshot)) {
      const rows = run.db
        .prepare(
          `SELECT msgid, msgid_plural AS msgidPlural, msgstr, msgstr_plural AS msgstrPlural
             FROM translation_units
            WHERE id IN (${batch.map(() => '?').join(', ')})
              AND blocked = 1 AND msgstr IS NOT NULL AND msgstr <> ''`,
        )
        .all(...batch) as {
        msgid: string;
        msgidPlural: string | null;
        msgstr: string;
        msgstrPlural: string | null;
      }[];
      for (const row of rows) {
        const failures = checkTranslation({
          ordinal: 0,
          msgid: row.msgid,
          ...(row.msgidPlural ? { msgidPlural: row.msgidPlural } : {}),
          msgstr: row.msgstr,
          ...(row.msgstrPlural ? { msgstrPlural: row.msgstrPlural } : {}),
        });
        const clip = (text: string): string => (text.length > 80 ? `${text.slice(0, 80)}…` : text);
        const refused = [row.msgstr, row.msgstrPlural].filter((text) => text !== null).map((text) => `"${clip(text)}"`).join(' / ');
        this.log(
          run,
          'warn',
          `${name}: kalite kontrolüne takıldı, gönderilmedi: "${clip(row.msgid)}" → ${refused}: ${failures.map((f) => `[${f.rule}] ${f.message}`).join(' ')}`,
          {
            project: card.projectPath,
            subProject: sub.label,
            source: row.msgid,
            sourcePlural: row.msgidPlural,
            translation: row.msgstr,
            translationPlural: row.msgstrPlural,
            failures,
          },
        );
      }
    }
  }

  private async approveAndSend(
    run: Run,
    card: CompletionCard,
    sub: TempProject & { label: string; path: string },
    snapshot: readonly number[],
    name: string,
    pendingOriginal: ReadonlyMap<number, PendingSnapshot> = new Map(),
  ): Promise<Outcome> {
    const { db, state } = run;
    const signal = run.controller.signal;
    // A stop asked for earlier must not approve or send anything.
    if (signal.aborted) return { kind: 'stopped' };
    requireOwnedProject(db, sub);
    const ref = this.subRef(run, card, sub.path);
    const saveSub = (patch: Parameters<typeof setSub>[2]): void => {
      if (ref) run.save(() => setSub(db, ref, patch));
    };
    /** A pending approval left and its outcome is not known. */
    let unknownSend = false;
    let failedPending = 0;

    this.logBlocked(run, card, sub, snapshot, name);

    // Owner-specified exception to "nothing is approved automatically": only the
    // snapshot, and only translations that exist and pass every blocking check.
    const candidates: number[] = [];
    for (const batch of inBatches(snapshot)) {
      const rows = db
        .prepare(
          `SELECT id FROM translation_units
            WHERE id IN (${batch.map(() => '?').join(', ')})
              AND state = 'review' AND blocked = 0 AND msgstr IS NOT NULL AND msgstr <> ''`,
        )
        .all(...batch) as { id: number }[];
      candidates.push(...rows.map((r) => r.id));
    }
    bulkApprove(db, candidates);

    let approved: number[] = [];
    for (const batch of inBatches(candidates)) {
      const rows = db
        .prepare(
          `SELECT id FROM translation_units
            WHERE id IN (${batch.map(() => '?').join(', ')}) AND state = 'ok' AND blocked = 0`,
        )
        .all(...batch) as { id: number }[];
      approved.push(...rows.map((r) => r.id));
    }

    /** `uploaded` excludes the pending rows approved in place, which are counted as they are approved. */
    const finish = (uploaded: number, dropped: number, approvedPending = 0): void => {
      const leftEmpty = snapshot.length - uploaded - approvedPending - dropped;
      state.leftEmpty += leftEmpty;
      state.droppedUpstream += dropped;
      state.sent += uploaded;
      saveSub({
        left: leftEmpty,
        dropped,
        // A refused approval leaves the sub-project resumable, whatever else was sent;
        // the sent strings are no longer open upstream.
        status: unknownSend ? 'unverified' : failedPending > 0 ? 'failed' : uploaded + approvedPending > 0 ? 'sent' : 'skipped',
      });
    };

    // What the exporter would really send (complete plural forms included).
    const exportable = (ids: readonly number[]): number =>
      ids.length === 0 ? 0 : exportProject(db, sub.id, { unitIds: ids }).exported;

    if (exportable(approved) === 0) {
      finish(0, 0);
      this.log(run, 'info', `${name}: gönderilecek çeviri yok (${snapshot.length} dizge boş bırakıldı).`);
      return { kind: 'completed' };
    }

    // The site may have moved while the model worked: a string somebody translated
    // meanwhile must not be overwritten. Untranslated rows are checked against the
    // untranslated export; pending rows are checked against the waiting/fuzzy export
    // and must still carry the exact submission we evaluated.
    state.currentStep = `Güncel durum denetleniyor: ${sub.label}`;
    let dropped = 0;
    try {
      const stillUntranslated = new Set<string>();
      const stillPending = new Map<string, { translation: string; translationPlural: string | null }>();
      for (const status of ['untranslated', 'waiting', 'fuzzy'] as const) {
        await sleep(run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS, signal);
        const html = await run.guard(name, () =>
          fetchPublicPage(exportUrl(sub.path, { status }), { signal, backoffMs: run.config.backoffMs }),
        );
        for (const unit of parsePo(html).units) {
          const key = unitKey(unit);
          if (status === 'untranslated') stillUntranslated.add(key);
          else if (unit.msgstr) {
            stillPending.set(key, { translation: unit.msgstr, translationPlural: unit.msgstrPlural ?? null });
          }
        }
      }
      requireOwnedProject(db, sub);
      const kept: number[] = [];
      for (const batch of inBatches(approved)) {
        const rows = db
          .prepare(
            `SELECT id, msgctxt, msgid, msgid_plural AS msgidPlural, msgstr, msgstr_plural AS msgstrPlural
               FROM translation_units
              WHERE id IN (${batch.map(() => '?').join(', ')})`,
          )
          .all(...batch) as {
          id: number;
          msgctxt: string | null;
          msgid: string;
          msgidPlural: string | null;
          msgstr: string | null;
          msgstrPlural: string | null;
        }[];
        for (const row of rows) {
          const key = unitKey(row);
          const original = pendingOriginal.get(row.id);
          const pending = original ? stillPending.get(key) : undefined;
          const remainsOpen = original
            ? pending?.translation === original.translation && pending.translationPlural === (original.translationPlural ?? null)
            : stillUntranslated.has(key);
          if (remainsOpen) kept.push(row.id);
          else {
            dropped += 1;
            this.log(
              run,
              'info',
              `${name}: "${row.msgid}" bu arada çevrilmiş, gönderilmedi (bekleyen öneri değişmiş olabilir).`,
              { project: card.projectPath, subProject: sub.label },
            );
          }
        }
      }
      approved = kept;
    } catch (err: unknown) {
      if (isHalt(err)) throw err;
      if (signal.aborted) return { kind: 'stopped' };
      this.log(
        run,
        'error',
        `${name}: güncel durum okunamadı, hiçbir şey gönderilmedi: ${errorText(err)}`,
        { project: card.projectPath, subProject: sub.label },
      );
      saveSub({ status: 'failed' });
      return { kind: 'failed' };
    }
    if (signal.aborted) return { kind: 'stopped' };
    let approvedPendingCount = 0;
    const pendingIds = approved.filter((id) => pendingOriginal.has(id));
    if (pendingIds.length > 0) {
      const unchangedPending: number[] = [];
      for (const batch of inBatches(pendingIds)) {
        const rows = db
          .prepare(
            `SELECT id, msgstr, msgstr_plural AS msgstrPlural
               FROM translation_units
              WHERE id IN (${batch.map(() => '?').join(', ')})`,
          )
          .all(...batch) as { id: number; msgstr: string | null; msgstrPlural: string | null }[];
        for (const row of rows) {
          const original = pendingOriginal.get(row.id);
          if (
            original &&
            sameTranslation(
              { translation: row.msgstr, translationPlural: row.msgstrPlural },
              original,
            )
          ) {
            unchangedPending.push(row.id);
          }
        }
      }
      try {
        const pendingResult = await this.approvePendingRows(run, card, sub, name, pendingOriginal, unchangedPending, {
          onSend: () => {
            requireOwnedProject(db, sub);
            requireRecorded(db, ref);
          },
          known: () => {
            if (!unknownSend) saveSub({ status: 'ready' });
          },
          unknown: () => {
            unknownSend = true;
            saveSub({ status: 'unverified' });
          },
        });
        failedPending = pendingResult.failed.size;
        approvedPendingCount = pendingResult.approved.size;
        if (approvedPendingCount > 0) {
          approved = approved.filter((id) => !pendingResult.approved.has(id));
        }
        if (pendingResult.failed.size > 0) {
          approved = approved.filter((id) => !pendingResult.failed.has(id));
          this.log(run, 'error', `${name}: ${pendingResult.failed.size} bekleyen çeviri onaylanamadı; gönderilmedi.`, {
            project: card.projectPath,
            subProject: sub.label,
            failedPending: [...pendingResult.failed],
          });
        }
      } catch (err: unknown) {
        if (isHalt(err)) throw err;
        if (signal.aborted) return { kind: 'stopped' };
        approved = approved.filter((id) => !unchangedPending.includes(id));
        failedPending = unchangedPending.length;
        this.log(run, 'error', `${name}: bekleyen çeviri onaylanamadı: ${errorText(err)}`, {
          project: card.projectPath,
          subProject: sub.label,
        });
      }
    }
    if (exportable(approved) === 0) {
      finish(0, dropped, approvedPendingCount);
      this.log(run, 'info', `${name}: gönderilecek çeviri kalmadı (${dropped} dizge bu arada çevrilmiş).`);
      return { kind: 'completed' };
    }

    state.currentStep = `Gönderiliyor: ${sub.label}`;
    // What the upload would turn current, by where each string stood before.
    const kinds = { untranslated: 0, waiting: 0, fuzzy: 0 };
    for (const batch of inBatches(approved)) {
      const rows = db
        .prepare(
          `SELECT id FROM translation_units
            WHERE id IN (${batch.map(() => '?').join(', ')})
              AND msgstr IS NOT NULL AND msgstr <> ''
              AND (msgid_plural IS NULL OR (msgstr_plural IS NOT NULL AND msgstr_plural <> ''))
              AND blocked = 0 AND state = 'ok'`,
        )
        .all(...batch) as { id: number }[];
      for (const row of rows) kinds[pendingOriginal.get(row.id)?.suggestion ?? 'untranslated'] += 1;
    }
    let posted = false;
    try {
      await sleep(run.config.pauseMs ?? DEFAULT_REQUEST_PAUSE_MS, signal);
      requireOwnedProject(db, sub);
      const result = await run.guard(name, () =>
        publishProjectToWporg(db, sub.id, {
          status: 'current',
          unitIds: approved,
          signal,
          onPostSent: () => {
            requireOwnedProject(db, sub);
            // Before the POST leaves; a failed write keeps it from leaving.
            requireRecorded(db, ref);
            posted = true;
          },
        }),
      );
      if (ref) run.save(() => recordSent(db, ref, kinds));
      finish(result.exported, dropped, approvedPendingCount);
      this.log(
        run,
        'success',
        `${name}: ${result.exported} dizge translate.wordpress.org'a gönderildi, ${snapshot.length - result.exported - dropped} dizge boş bırakıldı${dropped > 0 ? `, ${dropped} dizge bu arada çevrilmiş` : ''}.`,
        { project: card.projectPath, subProject: sub.label, exported: result.exported, dropped },
      );
      return { kind: 'completed' };
    } catch (err: unknown) {
      if (posted || unknownSend) saveSub({ status: 'unverified' });
      else saveSub({ status: signal.aborted ? 'queued' : 'failed' });
      if (isHalt(err)) throw err;
      if (signal.aborted && !posted) {
        this.log(run, 'warn', `${name}: durduruldu, içe aktarma isteği gönderilmedi.`, { project: card.projectPath, subProject: sub.label });
        return { kind: 'stopped' };
      }
      if (!posted) {
        // Nothing went out, so there is nothing to check on the site.
        this.log(run, 'error', `${name}: gönderilmedi: ${errorText(err)}`, { project: card.projectPath, subProject: sub.label });
        return { kind: 'failed' };
      }
      // The import may have been applied even when its result could not be read.
      this.log(
        run,
        'error',
        `${name}: gönderim sonucu doğrulanamadı: ${errorText(err)} İçe aktarma yine de uygulanmış olabilir; yeniden denemeden önce translate.wordpress.org üzerinde kontrol edin.`,
        { project: card.projectPath, subProject: sub.label, ...(signal.aborted ? { stoppedDuringUpload: true } : {}) },
      );
      return signal.aborted ? { kind: 'stopped' } : { kind: 'failed' };
    }
  }
}

export const completionWorkerManager = new CompletionWorkerManager();

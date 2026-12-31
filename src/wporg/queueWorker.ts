import { randomUUID } from 'node:crypto';
import type { Db } from '../db/open.ts';
import { getAppSetting } from '../db/appSettings.ts';
import { listAiAgents } from '../db/aiSettings.ts';
import { resolvePendingSubmissions } from '../server/resolvePending.ts';
import { createPrewarm, submissionOf, type Prewarm } from './queuePrewarm.ts';
import { createPool, PoolClosed, type Pool } from '../translate/pool.ts';
import { STAGGER_MS } from '../server/translate.ts';
import { lanesFor } from '../db/aiSettings.ts';
import type { TranslationProvider } from '../translate/types.ts';
import { ModelError } from '../server/errors.ts';
import { PROJECT_KEY_PATTERN, projectKey, scanQueueTargets } from './scanner.ts';
import {
  DuplicateTranslationError,
  fetchQueuePage,
  RefusedError,
  setTranslationStatus,
  submitTranslation,
} from './reviewer.ts';
import { createRateLimitGuard, RateLimitHalt, type RateLimitGuard } from './rateLimit.ts';
import { RateLimited } from './fetch.ts';
import { sameWording } from '../text/wording.ts';
import { logMessage } from '../db/logs.ts';
import { clearQueueActions, errorText, finalTranslationIds, recordQueueAction } from './queueActions.ts';
import {
  addProjects,
  addSubCounters,
  finishRun,
  getRun,
  isResumable,
  markRowKnown,
  markRowSending,
  progressWriter,
  recordQueueTargets,
  reopenRun,
  replaceRun,
  rollup,
  setProject,
  setSub,
  startProject,
  storedProjects,
  subStatuses,
  unknownRows,
  type ProgressWriter,
  type StoredProject,
  type SubRef,
} from '../db/pipeline.ts';
import { resumeEngine, type ResumeConfig } from './resume.ts';
import type { Judgement } from '../judge/verdict.ts';
import type { QueueRow } from './reviewer.ts';
import type { QueueFamily, QueueTarget } from './scanner.ts';
import type { Engine } from '../server/translate.ts';

export interface QueueWorkerConfig {
  family?: QueueFamily | 'all' | undefined;
  /**
   * Project keys from the preview (`wp-plugins/akismet`, `wp-themes/x`,
   * `patterns/core`). When set, only these projects are walked; when absent,
   * everything in `family` is.
   */
  targets?: string[] | undefined;
  mode?: 'dry_run' | 'apply' | undefined;
  autoApprove?: boolean | undefined;
  autoReject?: boolean | undefined;
  /**
   * Replace an unsuitable submission with the judge's proposal instead of
   * rejecting it. Excludes `autoReject`; a row without a usable proposal is left.
   */
  autoUpdate?: boolean | undefined;
  engine?: Engine | undefined;
  model?: string | undefined;
  pauseMs?: number | undefined;
  /** Wait before the one retry of a rate-limited request. Tests only; not accepted over HTTP. */
  cooldownMs?: number | undefined;
  /** Spacing of the model lanes' first requests. Tests only; not accepted over HTTP. */
  staggerMs?: number | undefined;
  /** `false` walks without preparing anything ahead. Tests only; not accepted over HTTP. */
  lookAhead?: boolean | undefined;
}

export interface QueueLog {
  time: string;
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

export interface QueueWorkerState {
  running: boolean;
  phase: 'idle' | 'scanning' | 'working' | 'done' | 'stopped' | 'error';
  mode: 'dry_run' | 'apply';
  targetsTotal: number;
  targetsCompleted: number;
  currentProject: string;
  currentQueue: string;
  rowsTotal: number;
  /** Rows the scan expects across every queue of this run (sum of the queue counts). */
  rowsExpected: number;
  rowsProcessed: number;
  /** Rows approved by this run (or, in dry run, that would be). Not rows that were already current. */
  approved: number;
  /** Rows rejected by this run (or, in dry run, that would be). Not rows that were already rejected. */
  rejected: number;
  /** Rows the model and the rules would approve that were already current. */
  alreadyApproved: number;
  /** Rows they would reject that were already rejected. */
  alreadyRejected: number;
  /** Unsuitable rows replaced with the proposal by this run (or, in dry run, that would be). */
  updated: number;
  skipped: number;
  logs: QueueLog[];
  error?: string | undefined;
  /** Identifies this run in `queue_actions`; empty before the first start. */
  runId: string;
  /** Who is judging: the CLI and the model it was started with. */
  engine: string;
  model: string;
  /** Model requests out right now, of the engine's lanes. */
  workers: { busy: number; total: number };
  /** Targets after the current one whose proposals are ready. */
  prepared: number;
}

const ENGINE_IDS: readonly string[] = ['opencode', 'agy', 'claude', 'codex'];
const FAMILIES: readonly string[] = ['plugin', 'theme', 'patterns', 'all'];
const MAX_TARGETS = 5000;

/**
 * Check an untrusted start request. Nothing is coerced: the string "false" is
 * not `false`, and a mode that is not exactly `dry_run` or `apply` must never
 * fall through to a live run. Throws a message for the 400 answer.
 */
export function parseQueueWorkerConfig(body: unknown): QueueWorkerConfig {
  if (body === null || body === undefined) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw new Error('İstek gövdesi bir nesne olmalı.');
  const input = body as Record<string, unknown>;
  const config: QueueWorkerConfig = {};

  if (input.mode !== undefined) {
    if (input.mode !== 'dry_run' && input.mode !== 'apply') {
      throw new Error('mode yalnızca "dry_run" veya "apply" olabilir.');
    }
    config.mode = input.mode;
  }
  for (const key of ['autoApprove', 'autoReject', 'autoUpdate'] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== 'boolean') throw new Error(`${key} true veya false olmalı.`);
    config[key] = input[key];
  }
  if (config.autoUpdate && config.autoReject) {
    throw new Error('autoUpdate ile autoReject birlikte açık olamaz.');
  }
  if (input.engine !== undefined) {
    if (typeof input.engine !== 'string' || !ENGINE_IDS.includes(input.engine)) {
      throw new Error(`Bilinmeyen engine; beklenen: ${ENGINE_IDS.join(', ')}.`);
    }
    config.engine = input.engine as Engine;
  }
  if (input.family !== undefined) {
    if (typeof input.family !== 'string' || !FAMILIES.includes(input.family)) {
      throw new Error(`Bilinmeyen family; beklenen: ${FAMILIES.join(', ')}.`);
    }
    config.family = input.family as QueueFamily | 'all';
  }
  if (input.targets !== undefined) {
    const list = input.targets;
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_TARGETS) {
      throw new Error(`targets, 1 ile ${MAX_TARGETS} arasında proje yolu içeren bir dizi olmalı.`);
    }
    for (const item of list) {
      if (typeof item !== 'string' || !PROJECT_KEY_PATTERN.test(item)) {
        throw new Error('targets yalnızca "wp-plugins/slug", "wp-themes/slug" veya "patterns/slug" biçiminde yollar içerebilir.');
      }
    }
    config.targets = [...new Set(list as string[])];
  }
  if (input.pauseMs !== undefined) {
    if (typeof input.pauseMs !== 'number' || !Number.isFinite(input.pauseMs) || input.pauseMs < 0) {
      throw new Error('pauseMs negatif olmayan bir sayı olmalı.');
    }
    config.pauseMs = input.pauseMs;
  }
  if (input.model !== undefined) {
    if (typeof input.model !== 'string') throw new Error('model bir metin olmalı.');
    config.model = input.model;
  }
  return config;
}

const DEFAULT_PAUSE_MS = 400;
/** How long the read that verifies a refused save may still take once Stop is pressed. */
const STOP_GRACE_MS = 5000;

/** Why a row a stop reached was left: nothing went out for it, so a resume judges it again. */
const STOPPED_UNSENT = 'İşlem durduruldu; istek gönderilmedi.';
const STOPPED_UNVERIFIED = 'İşlem durduruldu; önerinin geçerli olduğu doğrulanmadı, yeni işlem gönderilmedi.';

/** A write reached the request gate's end after the run had halted: it does not leave. */
class HaltedBeforeSend extends Error {
  constructor() {
    super('Çalışma durduruldu; istek gönderilmedi.');
  }
}

/** A write whose `sending` state could not be stored: it must not leave, and the run ends. */
class UnrecordedSend extends Error {
  constructor(cause?: unknown) {
    super('Gönderim durumu kaydedilemedi; hiçbir şey gönderilmedi. Çalışma durduruldu.', { cause });
  }
}

const UNKNOWN_ON_STOP = 'işlem durdurulurken istek uçuştaydı; sunucu uygulamış olabilir, GlotPress\'te kontrol edin.';
const UNKNOWN_ANSWER = 'istek gönderildi, sonucu doğrulanamadı; sunucu uygulamış olabilir, GlotPress\'te kontrol edin.';

/** A signal that aborts `ms` after `stop` does (counting at once when it already has). */
function graceAfter(stop: AbortSignal, ms: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (): void => {
    timer = setTimeout(() => controller.abort(), ms);
  };
  if (stop.aborted) arm();
  else stop.addEventListener('abort', arm, { once: true });
  return {
    signal: controller.signal,
    dispose: () => {
      stop.removeEventListener('abort', arm);
      clearTimeout(timer);
    },
  };
}
/** Upper bound on page fetches for one queue (re-fetches included); a guard against a walk that never ends. */
const MAX_FETCHES_PER_TARGET = 500;
/** The walk's proposals go before anything prepared ahead (whose priority is the target's position). */
const WALK_PRIORITY = -1;
/** Unseen rows gathered (whole pages at a time) before they are judged together. */
const GATHER_ROWS = 50;
const MAX_LOGS = 500;

/** Local date and time, Turkish style: 26.11.2026 14:03:07. */
function nowTime(): string {
  const d = new Date();
  const two = (n: number): string => String(n).padStart(2, '0');
  return `${two(d.getDate())}.${two(d.getMonth() + 1)}.${d.getFullYear()} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}

const idleState = (): QueueWorkerState => ({
  running: false,
  phase: 'idle',
  mode: 'dry_run',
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

/**
 * One start-to-finish run. The loop captures its own `Run` and touches nothing
 * else, so a run that is still unwinding after `stop()` can never write into the
 * state of a run started later.
 */
interface Run {
  id: string;
  db: Db;
  state: QueueWorkerState;
  controller: AbortController;
  engine: Engine;
  model: string | undefined;
  /** Set by the loop itself when it must end the run (not by the user's stop). */
  halted: boolean;
  /** The 429 policy of this run. */
  guard: RateLimitGuard;
  /** Aborted by a halt. */
  ended: AbortController;
  /** Aborted by a stop or a halt: what reads and model requests run under. Writes use `controller`. */
  live: AbortSignal;
  /** The model requests of this run, the walk's and the look-ahead's. */
  pool: Pool;
  provider: TranslationProvider | undefined;
  prewarm: Prewarm | undefined;
  /** Position of the target the walk is on. */
  walking: number;
  /** True once the loop has fully returned. */
  settled: boolean;
  done: Promise<void>;
  /** Progress writes (never fail the run). */
  save: ProgressWriter;
  /** Rows already finally decided (a resume); never judged, sent or audited again. */
  decided: ReadonlySet<number>;
  /** The persisted projects a resume works on; absent for a fresh run. */
  resume: StoredProject[] | undefined;
  /** The audit action of the row being decided, and its write's place in the progress record. */
  action: string;
  reason: string | undefined;
  sub: SubRef | undefined;
  /** The last error of the project at hand: its note. */
  note: string | null;
}

/** What a queue run stores to be resumed with. Never the cookie or a nonce. */
const storedConfig = (engine: Engine, model: string | undefined, config: QueueWorkerConfig): Record<string, unknown> => ({
  engine,
  model: model ?? '',
  mode: config.mode ?? 'dry_run',
  autoApprove: config.autoApprove ?? true,
  autoReject: config.autoUpdate ? false : (config.autoReject ?? true),
  autoUpdate: config.autoUpdate ?? false,
  family: config.family ?? 'all',
  ...(config.pauseMs !== undefined ? { pauseMs: config.pauseMs } : {}),
  ...(config.cooldownMs !== undefined ? { cooldownMs: config.cooldownMs } : {}),
  ...(config.staggerMs !== undefined ? { staggerMs: config.staggerMs } : {}),
});

/** One project of a run: its queues, and its persisted row. */
interface ProjectGroup {
  key: string;
  row: number | undefined;
  targets: QueueTarget[];
}

class QueueWorkerManager {
  private current: Run | null = null;

  getState(): QueueWorkerState {
    const run = this.current;
    const state = run?.state ?? idleState();
    return {
      ...state,
      logs: [...state.logs],
      ...(run
        ? {
            workers: { busy: run.pool.busy(), total: run.pool.lanes },
            prepared: run.settled ? 0 : (run.prewarm?.ahead(run.walking) ?? 0),
          }
        : {}),
    };
  }

  /** Resolves once the latest run has fully unwound (for tests and app quit). */
  whenIdle(): Promise<void> {
    return this.current ? this.current.done : Promise.resolve();
  }

  private log(run: Run, level: QueueLog['level'], text: string, details?: unknown): void {
    const logs = run.state.logs;
    logs.push({ time: nowTime(), level, text });
    if (level === 'error' || text.startsWith('? ')) run.note = text;
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);

    const dbLevel = level === 'success' || level === 'info' ? 'info' : level;
    const withRun =
      details && typeof details === 'object' ? { runId: run.id, ...details } : { runId: run.id };
    logMessage(run.db, { level: dbLevel, category: 'queue_worker', message: text, details: withRun });
  }

  stop(): QueueWorkerState {
    const run = this.current;
    if (run && run.state.running && !run.halted) {
      if (!run.controller.signal.aborted) {
        run.controller.abort();
        this.log(run, 'warn', 'İşlem durduruluyor.');
      }
      run.state.running = false;
      run.state.phase = 'stopped';
    }
    return this.getState();
  }

  /** True until the latest run has fully unwound. */
  isActive(): boolean {
    return Boolean(this.current && !this.current.settled);
  }

  private requireIdle(): void {
    if (this.current && !this.current.settled) {
      throw new Error(
        this.current.state.running
          ? 'Kuyruk tarayıcısı zaten çalışıyor.'
          : 'Önceki kuyruk işlemi henüz sonlanıyor; birkaç saniye sonra yeniden deneyin.',
      );
    }
  }

  private cookie(db: Db): string {
    const cookie = getAppSetting(db, 'wporg_cookie')?.trim();
    if (!cookie) {
      throw new Error(
        'WordPress.org oturum çerezi bulunamadı. Lütfen önce Ayarlar sekmesinden çerezinizi kaydedin.',
      );
    }
    return cookie;
  }

  /** `provider` is for tests only; it is not exposed over HTTP. */
  start(db: Db, config: QueueWorkerConfig = {}, provider?: TranslationProvider): QueueWorkerState {
    this.requireIdle();
    const cookie = this.cookie(db);

    // Which model judges is decided before anything starts, and never guessed:
    // with no agent enabled there is nobody to ask, and quietly using whichever
    // is first would spend somebody's quota on an engine the owner switched off.
    const agents = listAiAgents(db);
    let engine = config.engine;
    let model = config.model?.trim() || undefined;
    if (!engine) {
      const active = agents.find((a) => a.enabled);
      if (!active) {
        throw new Error(
          'Etkin bir yapay zekâ aracı yok. Lütfen Genel Ayarlar sekmesinden en az bir aracı etkinleştirin.',
        );
      }
      engine = active.id as Engine;
      model = model ?? (active.model.trim() || active.defaultModel.trim() || undefined);
    } else if (!model) {
      const chosen = agents.find((a) => a.id === engine);
      model = chosen?.model.trim() || chosen?.defaultModel.trim() || undefined;
    }

    return this.launch(db, cookie, { id: randomUUID(), engine, model, config, resume: undefined, provider });
  }

  /**
   * Take up the stored run again: only its unfinished and failed projects are
   * scanned (upstream is the truth), the audit is kept and rows already finally
   * decided are not touched. `requested` may name another tool.
   */
  resume(db: Db, requested: ResumeConfig = {}, provider?: TranslationProvider): QueueWorkerState {
    this.requireIdle();
    const stored = getRun(db, 'queue');
    const projects =
      stored && stored.status !== 'running' ? storedProjects(db, stored.id).filter((p) => isResumable(p.status)) : [];
    if (!stored || projects.length === 0) throw new Error('Sürdürülecek bir kuyruk çalışması yok.');
    const cookie = this.cookie(db);
    const { engine, model } = resumeEngine(db, stored.config, requested);
    // Stored by `storedConfig` from a request that had passed the checks.
    const { engine: _engine, model: _model, ...options } = stored.config;
    const config = options as QueueWorkerConfig;
    return this.launch(db, cookie, { id: stored.id, engine, model, config, resume: projects, provider });
  }

  private launch(
    db: Db,
    cookie: string,
    input: {
      id: string;
      engine: Engine;
      model: string | undefined;
      config: QueueWorkerConfig;
      resume: StoredProject[] | undefined;
      provider: TranslationProvider | undefined;
    },
  ): QueueWorkerState {
    const { id, engine, model, config, resume } = input;
    const mode = config.mode ?? 'dry_run';
    const save = progressWriter(db, 'queue_worker', id);
    const controller = new AbortController();
    const ended = new AbortController();
    const live = AbortSignal.any([controller.signal, ended.signal]);
    const run: Run = {
      id,
      db,
      controller,
      ended,
      live,
      pool: createPool({ lanes: lanesFor(db, engine), staggerMs: config.staggerMs ?? STAGGER_MS }),
      provider: input.provider,
      prewarm: undefined,
      walking: 0,
      guard: createRateLimitGuard({
        signal: live,
        cooldownMs: config.cooldownMs,
        onWait: (text) => this.log(run, 'warn', text),
      }),
      engine,
      model,
      halted: false,
      settled: false,
      done: Promise.resolve(),
      save,
      decided: new Set(resume ? [...finalTranslationIds(db, id, [STOPPED_UNSENT, STOPPED_UNVERIFIED]), ...unknownRows(db, id)] : []),
      resume,
      action: '',
      reason: undefined,
      sub: undefined,
      note: null,
      state: {
        ...idleState(),
        running: true,
        phase: 'scanning',
        mode,
        runId: id,
        engine,
        model: model ?? '',
      },
    };
    // Without its record nothing could be sent, so the run does not begin at all.
    try {
      if (resume) reopenRun(db, id, storedConfig(engine, model, config));
      else replaceRun(db, { id, kind: 'queue', config: storedConfig(engine, model, config) });
    } catch (err: unknown) {
      throw new Error(`Çalışma kaydı yazılamadı; çalışma başlatılmadı: ${errorText(err)}`);
    }
    // The audit table holds the latest run only: earlier decisions go before the
    // first row of this one is recorded. A table that cannot be cleared does not
    // stop the run; every row it then fails to record is logged as an error.
    if (!resume) {
      try {
        clearQueueActions(db);
      } catch {
        // see above
      }
    }
    this.current = run;

    save(() => {
      if (!resume) return;
      // The counters carry on from what is stored.
      const sums = db
        .prepare(
          `SELECT ifnull(sum(work_done), 0) AS rowsProcessed, ifnull(sum(approved), 0) AS approved,
                  ifnull(sum(rejected), 0) AS rejected, ifnull(sum(updated), 0) AS updated,
                  ifnull(sum(left_count), 0) AS skipped
             FROM pipeline_projects WHERE run_id = ?`,
        )
        .get(id) as Pick<QueueWorkerState, 'rowsProcessed' | 'approved' | 'rejected' | 'updated' | 'skipped'>;
      Object.assign(run.state, sums, { rowsTotal: sums.rowsProcessed });
    });

    this.log(
      run,
      'info',
      `Kuyruk tarayıcısı ${resume ? 'kaldığı yerden sürdürülüyor' : 'başlatıldı'} (Mod: ${mode === 'apply' ? 'Canlı Uygulama' : 'Simülasyon / Dry-Run'}; ${engine}/${model ?? 'varsayılan model'}).`,
    );

    // Run async loop in background
    run.done = this.execute(run, cookie, config).finally(() => {
      const { phase, error } = run.state;
      save(() => finishRun(db, id, phase === 'done' ? 'done' : phase === 'error' ? 'error' : 'stopped', error ?? null));
      run.settled = true;
    });

    return this.getState();
  }

  /**
   * Groups the scanned queues by project and records them. A fresh run inserts
   * its projects; a resume matches them with the stored ones, and one that no
   * longer has anything pending is done.
   */
  private recordTargets(run: Run, targets: QueueTarget[], unread: (project: StoredProject) => boolean): ProjectGroup[] {
    const { db } = run;
    const groups = new Map<string, ProjectGroup>();
    for (const target of targets) {
      const key = projectKey(target.family, target.slug);
      const group = groups.get(key) ?? { key, row: undefined, targets: [] };
      group.targets.push(target);
      groups.set(key, group);
    }

    run.save(() => {
      if (!run.resume) {
        addProjects(
          db,
          run.id,
          [...groups.values()].map(({ key, targets: [first] }) => ({
            projectPath: key,
            family: first!.family,
            slug: first!.slug,
            name: first!.name,
            url: first!.projectUrl ?? `https://translate.wordpress.org/locale/tr/default/${key}/`,
          })),
        );
      }
      const rows = new Map(storedProjects(db, run.id).map((p) => [p.projectPath, p]));
      const found: Parameters<typeof recordQueueTargets>[1][number][] = [];
      for (const group of groups.values()) {
        const project = rows.get(group.key);
        if (!project) continue;
        group.row = project.id;
        found.push({
          projectId: project.id,
          queues: group.targets.map((t) => ({ path: t.projectPath, queueStatus: t.status, count: t.count })),
        });
      }
      recordQueueTargets(db, found);
      /** A queue with nothing pending any more; an unverified one stays so. */
      const drop = (projectId: number, listed: readonly QueueTarget[]): void => {
        for (const sub of subStatuses(db, projectId)) {
          if (listed.some((t) => t.projectPath === sub.path && t.status === sub.queueStatus)) continue;
          db.prepare(
            `UPDATE pipeline_subprojects
                SET status = CASE WHEN status = 'unverified' THEN status WHEN sent > 0 THEN 'sent' ELSE 'skipped' END,
                    work_total = work_done, waiting_count = 0, fuzzy_count = 0
              WHERE project_id = ? AND project_path = ? AND queue_status = ?`,
          ).run(projectId, sub.path, sub.queueStatus);
        }
        rollup(db, projectId);
      };
      for (const project of run.resume ?? []) {
        const group = groups.get(project.projectPath);
        if (group) {
          drop(project.id, group.targets);
          continue;
        }
        if (unread(project)) {
          setProject(db, project.id, 'failed', 'Projenin kuyruğu okunamadı; yeniden sürdürülebilir.');
          continue;
        }
        drop(project.id, []);
        const unverified = subStatuses(db, project.id).some((sub) => sub.status === 'unverified');
        setProject(db, project.id, unverified ? 'unverified' : 'done', 'Bekleyen girdi kalmadı.');
      }
    });
    return [...groups.values()];
  }

  /** Ends the run from inside the loop: one error, and nothing more is processed. */
  private halt(run: Run, message: string, details?: unknown): void {
    if (run.halted || run.controller.signal.aborted) return;
    run.halted = true;
    const project = run.sub?.projectId;
    if (project !== undefined) run.save(() => setProject(run.db, project, 'failed', message));
    run.state.phase = 'error';
    run.state.error = message;
    this.log(run, 'error', message, details);
    // Ends the look-ahead and the reads; `running` falls once they have unwound.
    run.ended.abort();
  }

  private async execute(run: Run, cookie: string, config: QueueWorkerConfig): Promise<void> {
    const { db, state } = run;
    const signal = run.controller.signal;
    const stopped = (): boolean => signal.aborted || run.halted;

    try {
      this.log(run, 'info', 'WordPress.org bekleme kuyrukları taranıyor...');
      const selected = run.resume
        ? new Set(run.resume.map((p) => p.projectPath))
        : config.targets
          ? new Set(config.targets)
          : undefined;
      const unreadProjects = new Set<string>();
      const scanned = await scanQueueTargets({
        cookie,
        family: config.family ?? 'all',
        ...(selected ? { only: selected } : {}),
        signal,
        guard: run.guard,
        onLog: (level, text, details) => this.log(run, level, text, details),
        ...(run.resume ? { include: run.resume } : {}),
        onUnread: (project) => unreadProjects.add(project),
      });

      if (stopped()) return;

      // The scan already skips unselected projects; the filter is the guarantee.
      const targets = selected
        ? scanned.filter((t) => selected.has(projectKey(t.family, t.slug)))
        : scanned;

      const groups = this.recordTargets(run, targets, (project) => unreadProjects.has(project.projectPath));

      if (targets.length === 0) {
        this.log(run, 'info', 'İncelenecek bekleyen veya fuzzy girdisi olan proje bulunamadı.');
        state.phase = 'done';
        return;
      }

      state.targetsTotal = targets.length;
      state.rowsExpected = targets.reduce((n, t) => n + t.count, 0);
      if (run.resume) {
        run.save(() => {
          state.rowsExpected = (
            db.prepare(`SELECT ifnull(sum(work_total), 0) AS n FROM pipeline_projects WHERE run_id = ?`).get(run.id) as { n: number }
          ).n;
        });
      }
      state.phase = 'working';
      this.log(
        run,
        'info',
        `${targets.length} adet bekleme kuyruğu tespit edildi. İnceleme başlıyor...`,
      );

      const { engine, model } = run;
      const pauseMs = config.pauseMs ?? DEFAULT_PAUSE_MS;
      const autoApprove = config.autoApprove ?? true;
      const autoUpdate = config.autoUpdate ?? false;
      // Updating excludes rejecting, also when the request left `autoReject` out.
      const autoReject = autoUpdate ? false : (config.autoReject ?? true);

      const queue = groups.flatMap((group) => group.targets.map((target) => ({ group, target })));
      const prewarm = createPrewarm({
        db,
        targets: queue.map((entry) => entry.target),
        cookie,
        signal: run.live,
        guard: run.guard,
        pool: run.pool,
        decided: run.decided,
        apply: state.mode === 'apply',
        engine,
        model,
        provider: run.provider,
        pauseMs,
        maxFetches: MAX_FETCHES_PER_TARGET,
        onWarn: (text, details) => this.log(run, 'warn', text, details),
        onHalt: (message) => this.halt(run, message),
      });
      run.prewarm = prewarm;
      /** Whether a queue of the project at hand ended with errored rows. */
      let projectFailed = false;
      for (const [index, { group, target }] of queue.entries()) {
        if (stopped()) break;
        run.walking = index;

        const ref: SubRef | undefined =
          group.row === undefined
            ? undefined
            : { projectId: group.row, path: target.projectPath, queueStatus: target.status };
        const end = { failed: false, unverified: false };
        let written = false;
        if (ref) {
          run.save(() => {
            if (target === group.targets[0]) {
              projectFailed = false;
              run.note = null;
              startProject(db, ref.projectId);
            }
            end.unverified = subStatuses(db, ref.projectId).some(
              (s) => s.path === ref.path && s.queueStatus === ref.queueStatus && s.status === 'unverified',
            );
            // An unknown write stays on show, also when this walk is cut short.
            if (!end.unverified) setSub(db, ref, { status: 'translating' });
          });
        }
        run.sub = ref;

        state.currentProject = `${target.name} (${target.slug}${target.subProject ? `/${target.subProject}` : ''})`;
        state.currentQueue = target.queueUrl;
        this.log(
          run,
          'info',
          `Proje inceleniyor: ${state.currentProject} [${target.status.toUpperCase()} ~${target.count}]`,
        );

        // Nothing is sent for a target while its pages are being read ahead.
        if (config.lookAhead !== false) await prewarm.ready(index);
        if (stopped()) break;

        // Rows are tracked by translation id, not by page: in `apply` mode every
        // status change removes the row from the waiting/fuzzy filter, so the
        // pages shift under the walk.
        const seen = new Set<number>(run.decided);
        const leftUrls = new Set<string>();
        let startUrl: string | undefined = target.queueUrl;
        let fetches = 0;
        let capped = false;
        const pause = async (): Promise<void> => {
          if (pauseMs > 0) await new Promise((resolve) => setTimeout(resolve, pauseMs));
        };

        while (startUrl && !capped && !stopped()) {
          // Follow the pager until enough unseen rows are in hand. Nothing is
          // sent while gathering, so the pages hold still. Rows left in the
          // queue pile up on the first pages, and judging each fetch on its own
          // would send the model ever smaller batches.
          const gathered: { row: QueueRow; setStatusUrl: string; saveUrl: string; pageUrl: string }[] = [];
          const gatheredIds = new Set<number>();
          const fetchedNow = new Set<string>();
          let url: string | undefined = startUrl;
          let after: string | undefined;

          while (url && !stopped()) {
            if (fetches >= MAX_FETCHES_PER_TARGET) {
              this.log(
                run,
                'warn',
                `Proje (${target.slug}) için sayfa getirme sınırına (${MAX_FETCHES_PER_TARGET}) ulaşıldı; bu kuyruk bırakılıp sonrakine geçiliyor.`,
                { target, url },
              );
              capped = true;
              break;
            }
            fetches++;
            const pageUrlNow: string = url;
            const page = await run.guard(`${target.slug}: kuyruk sayfası`, () => fetchQueuePage(pageUrlNow, cookie, run.live));
            fetchedNow.add(url);
            if (page.rows.length === 0) {
              if (fetches === 1 && target.count > 0) {
                const warnMsg = `Proje (${target.slug}) için ~${target.count} bekleyen bildirilmişti ancak sayfada satır bulunamadı. GlotPress arayüz şablonu değişmiş veya kuyruk temizlenmiş olabilir.`;
                this.log(run, 'warn', warnMsg, { target, url });
              }
              after = undefined;
              break;
            }

            const fresh = page.rows.filter((r) => !seen.has(r.translationId) && !gatheredIds.has(r.translationId));

            // Rows that could still be acted on (not already settled) but carry no
            // approve and no reject nonce at all: the session has expired or the
            // markup changed. Saying so once beats one error per row for the rest
            // of the run.
            if (state.mode === 'apply') {
              const actionable = fresh.filter(
                (r) => r.status !== 'current' && r.status !== 'rejected',
              );
              if (actionable.length > 0 && actionable.every((r) => !r.approveNonce && !r.rejectNonce)) {
                this.halt(
                  run,
                  `GlotPress sayfasında ${actionable.length} satır var ancak hiçbirinde onay/ret noncesi yok. Oturum süresi dolmuş veya arayüz şablonu değişmiş olabilir; çalışma durduruldu.`,
                  { target: target.slug, url },
                );
                return;
              }
            }

            for (const row of fresh) {
              gatheredIds.add(row.translationId);
              gathered.push({ row, setStatusUrl: page.setStatusUrl, saveUrl: page.saveUrl, pageUrl: url });
            }

            const next = page.nextPageUrl;
            after = next && !fetchedNow.has(next) && !leftUrls.has(next) ? next : undefined;
            // A starting page with nothing new is exhausted: later cycles begin
            // at the page after it.
            if (gathered.length === 0 && url === startUrl && after) {
              leftUrls.add(url);
              startUrl = after;
            }
            if (gathered.length >= GATHER_ROWS) break;
            url = after;
            if (url) await pause();
          }

          if (stopped() || gathered.length === 0) break;

          state.rowsTotal += gathered.length;

          // Queue policy is deliberately different from the general AI judge:
          // an exact local match is actionable, while a non-matching submission
          // is either rejected or gets a translation proposal. It must not be
          // approved merely because a judge model guessed that it was fine.
          const resolve = (answersOnly: boolean) =>
            resolvePendingSubmissions(
              db,
              { projectPath: target.projectPath, items: gathered.map(({ row }) => submissionOf(row)) },
              {
                engine,
                ...(model ? { model } : {}),
                ...(engine === 'opencode' ? { agent: 'wp-translator' } : {}),
                ...(run.provider ? { provider: run.provider } : {}),
                signal: run.live,
                pool: run.pool,
                priority: WALK_PRIORITY,
                ...(config.lookAhead !== false ? { answers: prewarm.record(index) } : {}),
                answersOnly,
              },
            );
          // A model that cannot be reached will not be reachable for the next
          // page either. No other provider is tried: switching engines would
          // spend quota the owner did not choose.
          const unreachable = (reason: string): void =>
            this.halt(
              run,
              `Model ulaşılamıyor (${engine}/${model ?? 'varsayılan model'}): ${run.pool.failure() ?? reason}. Çalışma durduruldu.`,
              { engine, model, reason: run.pool.failure() ?? reason, project: target.slug },
            );

          let judgeResult: Awaited<ReturnType<typeof resolvePendingSubmissions>>;
          /** The model's failure when some gathered rows need an answer it can no longer give. */
          let down: string | undefined;
          try {
            judgeResult = await resolve(false);
          } catch (err: unknown) {
            if (stopped()) return;
            if (!(err instanceof ModelError) && !(err instanceof PoolClosed)) throw err;
            const reason = err instanceof ModelError ? err.reason : err.message;
            run.pool.fail(reason);
            // Requests already out may still answer; then act on every row that
            // needs nothing new, and only after that end the run.
            await prewarm.settled();
            if (stopped()) return;
            try {
              judgeResult = await resolve(true);
            } catch (again: unknown) {
              if (stopped()) return;
              if (!(again instanceof ModelError)) throw again;
              unreachable(reason);
              return;
            }
            if (judgeResult.judgements.length < gathered.length) down = reason;
          }
          if (stopped()) break;

          if (judgeResult.unreachable) {
            unreachable(judgeResult.unreachable);
            return;
          }

          const judgementMap = new Map(judgeResult.judgements.map((j) => [j.id, j]));

          let sent = false;
          for (const { row, setStatusUrl, saveUrl, pageUrl } of gathered) {
            if (stopped()) break;

            const judgement = judgementMap.get(row.translationId);
            if (down !== undefined && !judgement) {
              state.rowsTotal--;
              continue;
            }
            seen.add(row.translationId);
            state.rowsProcessed++;
            const before = { approved: state.approved, rejected: state.rejected, updated: state.updated, skipped: state.skipped };
            run.action = '';
            run.reason = undefined;
            const requestSent = await this.decide(run, {
              row,
              target,
              judgement,
              setStatusUrl,
              saveUrl,
              pageUrl,
              cookie,
              autoApprove,
              autoReject,
              autoUpdate,
            });
            sent = sent || requestSent;

            const unknown = run.action.endsWith('_indeterminate');
            const errored = /_(error|failed)$/.test(run.action);
            end.unverified ||= unknown;
            end.failed ||= errored;
            written ||= requestSent && !unknown && !errored;
            if (ref) {
              run.save(() => {
                if (requestSent && !unknown) {
                  markRowKnown(db, run.id, ref, row.translationId, end.unverified ? 'unverified' : 'translating');
                }
                // What a resume takes up again (errored, or stopped before it went out) is not counted as done.
                if (errored || run.reason === STOPPED_UNSENT || run.reason === STOPPED_UNVERIFIED) return;
                addSubCounters(db, ref, {
                  workDone: 1,
                  approved: state.approved - before.approved,
                  rejected: state.rejected - before.rejected,
                  updated: state.updated - before.updated,
                  left: state.skipped - before.skipped,
                  sent: requestSent && !unknown ? 1 : 0,
                });
              });
            }

            // Small pause between row actions
            if (pauseMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(pauseMs, 200)));
            }
          }

          if (stopped()) break;
          if (down !== undefined) {
            unreachable(down);
            return;
          }

          // Whatever was sent to translate.wordpress.org has left the filter, so
          // the rows that followed have moved up: fetch from the same starting
          // page again (rows already seen are skipped). Otherwise nothing moved
          // and the walk goes on after the last page gathered.
          if (!sent) {
            for (const walked of fetchedNow) leftUrls.add(walked);
            startUrl = after;
          }
          if (startUrl) await pause();
        }

        // A stop or a halt leaves the rest to `finishRun` and a resume.
        if (stopped()) {
          break;
        }

        prewarm.done(index);
        run.sub = undefined;
        state.targetsCompleted++;
        projectFailed ||= end.failed || capped;
        if (ref) {
          run.save(() => {
            setSub(db, ref, {
              status: end.unverified ? 'unverified' : end.failed || capped ? 'failed' : written ? 'sent' : 'skipped',
            });
            if (!end.failed && !capped) {
              db.prepare(
                `UPDATE pipeline_subprojects SET work_total = work_done
                  WHERE project_id = ? AND project_path = ? AND queue_status = ?`,
              ).run(ref.projectId, ref.path, ref.queueStatus);
              setSub(db, ref, {});
            }
            if (target === group.targets[group.targets.length - 1]) {
              const status = projectFailed
                ? 'failed'
                : subStatuses(db, ref.projectId).some((s) => s.status === 'unverified')
                  ? 'unverified'
                  : 'done';
              setProject(db, ref.projectId, status, status === 'done' ? null : run.note);
            }
          });
        }
        if (pauseMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }
      }

      await prewarm.close();
      if (!stopped()) {
        state.phase = 'done';
        this.log(
          run,
          'success',
          `Tarama tamamlandı! ${state.approved} onay, ${state.rejected} ret, ${state.updated} öneriyle güncelleme, ${state.skipped} kararsız/atlandı (${state.alreadyApproved} zaten onaylı, ${state.alreadyRejected} zaten reddedilmiş).`,
        );
      }
    } catch (err: unknown) {
      if (!signal.aborted && !run.halted && (err instanceof RateLimitHalt || err instanceof UnrecordedSend)) {
        this.halt(run, err.message);
      } else if (!signal.aborted && !run.halted) {
        const msg = errorText(err);
        state.phase = 'error';
        state.error = msg;
        this.log(run, 'error', `Beklenmeyen hata: ${msg}`);
      }
    } finally {
      run.ended.abort();
      await run.prewarm?.close();
      state.running = false;
      if (signal.aborted) {
        state.phase = 'stopped';
        this.log(run, 'warn', 'İşlem durduruldu.');
      }
    }
  }

  /**
   * Acts on one judged row and writes its audit record, in either mode. Resolves
   * to whether a request was sent to translate.wordpress.org for it.
   */
  private async decide(
    run: Run,
    input: {
      row: QueueRow;
      target: QueueTarget;
      judgement: Judgement | undefined;
      setStatusUrl: string;
      saveUrl: string;
      pageUrl: string;
      cookie: string;
      autoApprove: boolean;
      autoReject: boolean;
      autoUpdate: boolean;
    },
  ): Promise<boolean> {
    const { row, target, judgement, setStatusUrl, cookie } = input;
    const { state } = run;
    const signal = run.controller.signal;
    const verdict = judgement?.verdict ?? 'unknown';
    const usedModel = judgement?.basis === 'model' || judgement?.basis === 'memory' || judgement === undefined;

    const logDetails = {
      translationId: row.translationId,
      originalId: row.originalId,
      rowId: row.rowId,
      projectSlug: target.slug,
      projectPath: target.projectPath,
      // No nonce here or in any other logged detail: they are credentials.
      setStatusUrl,
      source: row.source,
      sourcePlural: row.sourcePlural,
      translation: row.translation,
      translationPlural: row.translationPlural,
      context: row.context,
      verdict,
      basis: judgement?.basis,
      reason: judgement?.reason,
      mode: state.mode,
    };

    // A failed audit write must not abort the run: by the time it is written the
    // POST has usually been applied, and stopping here would leave the row
    // published but unaudited with the rest of the queue untouched. It is logged
    // as an error (with what was meant to be recorded) and the run continues.
    const audit = (action: string, httpError?: string, reasonOverride?: string): void => {
      run.action = action;
      run.reason = reasonOverride;
      try {
        recordQueueAction(run.db, {
          runId: run.id,
          mode: state.mode,
          projectPath: target.projectPath,
          slug: target.slug,
          translationId: row.translationId,
          source: row.source,
          translation: row.translation,
          action,
          verdict,
          basis: judgement?.basis,
          // Only a model's own (or remembered) answer was given by an engine; a
          // check or a glossary match was not, and must not claim one.
          engine: usedModel ? run.engine : undefined,
          model: usedModel ? (run.model ?? 'default') : undefined,
          reason: reasonOverride ?? judgement?.reason,
          expected: judgement?.expected,
          proposal: judgement?.proposal,
          httpError,
        });
      } catch (err: unknown) {
        this.log(
          run,
          'error',
          `Denetim kaydı yazılamadı (#${row.translationId}, ${action}): ${errorText(err)}. Satır işlenmiş olabilir; GlotPress'te kontrol edin.`,
          { ...logDetails, action: 'audit_failed', recordedAction: action, error: errorText(err) },
        );
      }
    };

    // True once a request to translate.wordpress.org was made for this row,
    // whatever came of it (the row may have left the filter all the same).
    let sent = false;
    // True while a write that really went out could have been applied: from the
    // moment it leaves the request gate, unless the answer was a 429.
    let inFlight = false;
    // True while the last request of a write that went out was answered 429.
    let refused = false;
    const write = (what: string, send: (onSend: () => void) => Promise<unknown>): Promise<unknown> => {
      inFlight = refused = false;
      return run.guard(`#${row.translationId} ${what}`, async () => {
        try {
          return await send(() => {
            if (run.halted) throw new HaltedBeforeSend();
            const at = run.sub;
            if (!at) throw new UnrecordedSend();
            try {
              run.db.transaction(() => markRowSending(run.db, run.id, at, row.translationId))();
            } catch (err: unknown) {
              throw new UnrecordedSend(err);
            }
            sent = inFlight = true;
            refused = false;
          });
        } catch (err: unknown) {
          if (err instanceof RateLimited) {
            inFlight = false;
            refused = true;
          }
          throw err;
        }
      });
    };
    const REFUSED_THEN_STOPPED =
      'İstek gönderildi, translate.wordpress.org 429 (istek sınırı) yanıtı verdi; yeniden denemeden önce durduruldu. GlotPress\'te kontrol edin.';

    const REFUSED_THEN_HALTED =
      'translate.wordpress.org 429 (istek sınırı) yanıtı verdi ve çalışma durduruldu; değişiklik uygulanmadı.';

    /** The POST's outcome. A request that went out without a clear answer may or may not have been applied. */
    const post = async (
      status: 'current' | 'rejected',
      nonce: string,
    ): Promise<{ error?: string; indeterminate?: string; notSent?: boolean; halt?: boolean }> => {
      try {
        await write(status === 'current' ? 'onayı' : 'reddi', (onSend) =>
          setTranslationStatus(setStatusUrl, row.translationId, status, nonce, cookie, signal, onSend),
        );
        return {};
      } catch (err: unknown) {
        if (err instanceof UnrecordedSend) throw err;
        const error = errorText(err);
        if (err instanceof RateLimitHalt) return { error, halt: true };
        if (inFlight && !(err instanceof RefusedError)) {
          return { error, indeterminate: signal.aborted ? UNKNOWN_ON_STOP : UNKNOWN_ANSWER };
        }
        // A halt raised elsewhere in the run (the look-ahead's 429) while this write was
        // answered 429: it was not applied, so a resume may repeat it.
        if (refused && run.halted && !signal.aborted) return { error: REFUSED_THEN_HALTED, halt: true };
        // Or it reached this write before it went out.
        if ((!signal.aborted && !run.halted) || inFlight) return { error };
        return refused ? { error: REFUSED_THEN_STOPPED, indeterminate: REFUSED_THEN_STOPPED } : { error, notSent: true };
      }
    };

    /** A stop reached the write before it went out: the row stays in the queue. */
    const leftUnsent = (action: 'left_approvable' | 'left_rejectable'): void => {
      state.skipped++;
      const message = STOPPED_UNSENT;
      this.log(run, 'warn', `― BIRAKILDI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [${message}]`, {
        ...logDetails,
        action,
        reason: message,
      });
      audit(action, undefined, message);
    };

    if (verdict === 'exact' || verdict === 'agreed') {
      if (row.status === 'current') {
        state.alreadyApproved++;
        this.log(run, 'info', `― ZATEN ONAYLI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}"`, {
          ...logDetails,
          action: 'already_approved',
        });
        audit('already_approved');
      } else if (state.mode === 'apply' && input.autoApprove) {
        if (!row.approveNonce) {
          const errMsg = `Satır #${row.translationId} onaylanamadı: GlotPress onay noncesi bulunamadı. Oturum süresi dolmuş veya arayüz şablonu değişmiş olabilir.`;
          this.log(run, 'error', errMsg, { ...logDetails, action: 'approve_failed' });
          audit('approve_failed', 'onay noncesi bulunamadı');
        } else {
          const outcome = await post('current', row.approveNonce);
          if (!outcome.error) {
            state.approved++;
            this.log(run, 'success', `✓ ONAYLANDI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}"`, {
              ...logDetails,
              action: 'approved',
            });
            audit('approved');
          } else if (outcome.notSent) {
            leftUnsent('left_approvable');
          } else if (outcome.indeterminate) {
            this.log(
              run,
              signal.aborted ? 'warn' : 'error',
              `? ONAY BELİRSİZ (${row.translationId}): ${outcome.indeterminate}`,
              { ...logDetails, action: 'approve_indeterminate', error: outcome.error },
            );
            audit('approve_indeterminate', outcome.error);
          } else {
            // A halt is the run's one error; the row's own line is then a warning.
            this.log(run, outcome.halt ? 'warn' : 'error', `Onaylanamadı (${row.translationId}): ${outcome.error}`, {
              ...logDetails,
              action: 'approve_error',
              error: outcome.error,
            });
            audit('approve_error', outcome.error);
            if (outcome.halt) this.halt(run, outcome.error, logDetails);
          }
        }
      } else if (state.mode === 'apply') {
        // Apply mode with auto-approve off: the row was judged fine and LEFT in
        // the queue; it is not an approval and must not be counted as one.
        state.skipped++;
        const why = judgement?.reason ? `${judgement.reason}; ` : '';
        this.log(
          run,
          'info',
          `― BIRAKILDI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [${why}uygun bulundu, otomatik onay kapalı]`,
          { ...logDetails, action: 'left_approvable' },
        );
        audit('left_approvable');
      } else {
        state.approved++;
        this.log(run, 'info', `✓ ONAY ADAYI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}"`, {
          ...logDetails,
          action: 'candidate_approve',
        });
        audit('candidate_approve');
      }
    } else if (verdict === 'flagged') {
      const reason = judgement?.reason || 'Kalite/üslup kontrolünü geçemedi';
      if (row.status === 'rejected') {
        state.alreadyRejected++;
        this.log(run, 'warn', `― ZATEN REDDEDİLMİŞ #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}"`, {
          ...logDetails,
          action: 'already_rejected',
        });
        audit('already_rejected');
      } else if (input.autoUpdate) {
        // Owner decision: with "update" on nothing is rejected. A row is replaced
        // with the proposal (the model's, or the glossary's wording when the
        // model gave none); a row without a usable one is left in the queue.
        const proposal = row.sourcePlural ? undefined : judgement?.proposal;
        const usable = proposal !== undefined && !sameWording(proposal, row.translation);
        if (!usable) {
          state.skipped++;
          const why = row.sourcePlural
            ? 'çoğul kaynak için öneri yok'
            : judgement?.basis === 'check'
              ? 'teknik hata için güvenli otomatik öneri yok'
              : `kullanılabilir öneri yok${judgement?.reason ? ` (${judgement.reason})` : ''}`;
          this.log(
            run,
            'info',
            `― BIRAKILDI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [Gerekçe: ${reason}; ${why}]`,
            { ...logDetails, reason, action: 'left_rejectable' },
          );
          audit('left_rejectable', undefined, `${reason}; ${why}`);
        } else if (state.mode !== 'apply') {
          state.updated++;
          this.log(
            run,
            'info',
            `✎ GÜNCELLEME ADAYI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" ⇒ "${proposal}" [Gerekçe: ${reason}]`,
            { ...logDetails, reason, proposal, action: 'candidate_update' },
          );
          audit('candidate_update', undefined, reason);
        } else {
          let error: string | undefined;
          let halt = false;
          /** The answer said clearly that the change was not made. */
          let definite = false;
          // The save was refused as a duplicate and the history has not confirmed it yet.
          let unverified = false;
          const history = new URL(input.pageUrl);
          history.search = '';
          history.searchParams.set('filters[original_id]', String(row.originalId));
          history.searchParams.set('filters[status]', 'either');

          const existing = async (readSignal: AbortSignal | undefined, timeoutMs?: number) => {
            let url: string | undefined = history.href;
            const visited = new Set<string>();
            while (url) {
              if (visited.has(url) || visited.size >= MAX_FETCHES_PER_TARGET) {
                throw new Error('Çeviri geçmişi tam olarak okunamadı.');
              }
              visited.add(url);
              const pageUrl: string = url;
              const page = await run.guard(`#${row.translationId} çeviri geçmişi`, () =>
                fetchQueuePage(pageUrl, cookie, readSignal, timeoutMs),
              );
              const matches = page.rows.filter((candidate) =>
                candidate.originalId === row.originalId && sameWording(candidate.translation, proposal),
              );
              const match = matches.find((candidate) => candidate.status === 'current')
                ?? matches.find((candidate) => candidate.status === 'waiting' || candidate.status === 'fuzzy');
              if (match) return { match, endpoint: page.setStatusUrl };
              url = page.nextPageUrl;
            }
            return undefined;
          };

          try {
            let found = await existing(signal);
            if (!found) {
              signal.throwIfAborted();
              if (!row.saveNonce) {
                const message = 'GlotPress kaydetme noncesi bulunamadı.';
                this.log(run, 'error', message, { ...logDetails, proposal, action: 'update_failed' });
                audit('update_failed', message);
                return false;
              }
              const saveNonce = row.saveNonce;
              try {
                await write('öneri kaydı', (onSend) =>
                  submitTranslation(input.saveUrl, row.originalId, proposal, saveNonce, cookie, signal, onSend),
                );
              } catch (err) {
                if (!(err instanceof DuplicateTranslationError)) throw err;
                inFlight = false;
                unverified = true;
                // The save was refused. Finish a bounded read even if Stop arrives,
                // but use the run signal for every subsequent mutation.
                const grace = graceAfter(signal, STOP_GRACE_MS);
                try {
                  found = await existing(grace.signal, STOP_GRACE_MS);
                } finally {
                  grace.dispose();
                }
                if (!found) throw new Error(err.message + ' Mevcut çeviri geçmişte doğrulanamadı.');
                unverified = false;
              }
            }
            if (found && found.match.status !== 'current') {
              signal.throwIfAborted();
              if (!found.match.approveNonce) throw new Error('Eşleşen çevirinin onay noncesi bulunamadı.');
              const { endpoint, match } = found;
              const approveNonce = found.match.approveNonce;
              await write('onayı', (onSend) =>
                setTranslationStatus(endpoint, match.translationId, 'current', approveNonce, cookie, signal, onSend),
              );
            }
          } catch (err) {
            if (err instanceof UnrecordedSend) throw err;
            error = errorText(err);
            halt = err instanceof RateLimitHalt;
            definite = err instanceof RefusedError;
            if (refused && run.halted && !signal.aborted) {
              error = REFUSED_THEN_HALTED;
              halt = true;
            }
          }
          const lost = error !== undefined && inFlight && !definite;
          const unknownOutcome =
            !signal.aborted || inFlight
              ? undefined
              : unverified
                ? 'İstek gönderildi, GlotPress aynı çevirinin zaten var olduğunu bildirdi; işlem durdurulduğu için sonuç doğrulanamadı. GlotPress\'te kontrol edin.'
                : refused
                  ? REFUSED_THEN_STOPPED
                  : undefined;
          if (error && (signal.aborted || (run.halted && !halt)) && !inFlight && !unknownOutcome) {
            state.skipped++;
            const message = STOPPED_UNVERIFIED;
            this.log(run, 'warn', message, { ...logDetails, proposal, action: 'left_rejectable', reason: message });
            audit('left_rejectable', undefined, message);
            return sent;
          }
          if (error === undefined) {
            state.updated++;
            this.log(
              run,
              'success',
              `✎ GÜNCELLENDİ #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" ⇒ "${proposal}" [Gerekçe: ${reason}]`,
              { ...logDetails, reason, proposal, action: 'updated' },
            );
            audit('updated', undefined, reason);
          } else if (lost || unknownOutcome) {
            this.log(
              run,
              signal.aborted ? 'warn' : 'error',
              `? GÜNCELLEME BELİRSİZ (${row.translationId}): ${unknownOutcome ?? (signal.aborted ? UNKNOWN_ON_STOP : UNKNOWN_ANSWER)}`,
              { ...logDetails, proposal, action: 'update_indeterminate', error },
            );
            audit('update_indeterminate', unknownOutcome ?? error);
          } else {
            this.log(run, halt ? 'warn' : 'error', `Güncellenemedi (${row.translationId}): ${error}`, {
              ...logDetails,
              proposal,
              action: 'update_error',
              error,
            });
            audit('update_error', error);
            if (halt) this.halt(run, error, logDetails);
          }
        }
      } else if (state.mode === 'apply' && input.autoReject) {
        if (!row.rejectNonce) {
          const errMsg = `Satır #${row.translationId} reddedilemedi: GlotPress ret noncesi bulunamadı. Oturum süresi dolmuş veya arayüz şablonu değişmiş olabilir.`;
          this.log(run, 'error', errMsg, { ...logDetails, action: 'reject_failed' });
          audit('reject_failed', 'ret noncesi bulunamadı');
        } else {
          const outcome = await post('rejected', row.rejectNonce);
          if (!outcome.error) {
            state.rejected++;
            this.log(
              run,
              'warn',
              `✗ REDDEDİLDİ #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [Gerekçe: ${reason}]`,
              { ...logDetails, reason, action: 'rejected' },
            );
            audit('rejected', undefined, reason);
          } else if (outcome.notSent) {
            leftUnsent('left_rejectable');
          } else if (outcome.indeterminate) {
            this.log(
              run,
              signal.aborted ? 'warn' : 'error',
              `? RET BELİRSİZ (${row.translationId}): ${outcome.indeterminate}`,
              { ...logDetails, action: 'reject_indeterminate', error: outcome.error },
            );
            audit('reject_indeterminate', outcome.error);
          } else {
            this.log(run, outcome.halt ? 'warn' : 'error', `Reddedilemedi (${row.translationId}): ${outcome.error}`, {
              ...logDetails,
              action: 'reject_error',
              error: outcome.error,
            });
            audit('reject_error', outcome.error);
            if (outcome.halt) this.halt(run, outcome.error, logDetails);
          }
        }
      } else if (state.mode === 'apply') {
        state.skipped++;
        this.log(
          run,
          'info',
          `― BIRAKILDI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [Gerekçe: ${reason}; otomatik ret kapalı]`,
          { ...logDetails, reason, action: 'left_rejectable' },
        );
        audit('left_rejectable', undefined, reason);
      } else {
        state.rejected++;
        this.log(
          run,
          'warn',
          `✗ RET ADAYI #${row.translationId} (${target.slug}): "${row.source}" → "${row.translation}" [Gerekçe: ${reason}]`,
          { ...logDetails, reason, action: 'candidate_reject' },
        );
        audit('candidate_reject', undefined, reason);
      }
    } else {
      state.skipped++;
      const note = judgement?.reason || 'Kararsız';
      this.log(run, 'info', `― BIRAKILDI #${row.translationId} (${target.slug}): "${row.source}" [${note} - kuyrukta bırakıldı]`, {
        ...logDetails,
        action: 'skipped',
      });
      audit('skipped');
    }
    return sent;
  }
}

export const queueWorkerManager = new QueueWorkerManager();

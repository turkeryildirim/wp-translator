import { randomUUID } from 'node:crypto';
import type { Db } from '../db/open.ts';
import { getAppSetting } from '../db/appSettings.ts';
import { listAiAgents } from '../db/aiSettings.ts';
import { judgeSubmissions } from '../server/judge.ts';
import { proposeTranslations } from '../server/propose.ts';
import { PROJECT_KEY_PATTERN, projectKey, scanQueueTargets } from './scanner.ts';
import { fetchQueuePage, setTranslationStatus, submitTranslation } from './reviewer.ts';
import { logMessage } from '../db/logs.ts';
import { clearQueueActions, errorText, recordQueueAction } from './queueActions.ts';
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
/** Upper bound on page fetches for one queue (re-fetches included); a guard against a walk that never ends. */
const MAX_FETCHES_PER_TARGET = 500;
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
  /** True once the loop has fully returned. */
  settled: boolean;
  done: Promise<void>;
}

class QueueWorkerManager {
  private current: Run | null = null;

  getState(): QueueWorkerState {
    const state = this.current?.state ?? idleState();
    return { ...state, logs: [...state.logs] };
  }

  /** Resolves once the latest run has fully unwound (for tests and app quit). */
  whenIdle(): Promise<void> {
    return this.current ? this.current.done : Promise.resolve();
  }

  private log(run: Run, level: QueueLog['level'], text: string, details?: unknown): void {
    const logs = run.state.logs;
    logs.push({ time: nowTime(), level, text });
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);

    const dbLevel = level === 'success' || level === 'info' ? 'info' : level;
    const withRun =
      details && typeof details === 'object' ? { runId: run.id, ...details } : { runId: run.id };
    logMessage(run.db, { level: dbLevel, category: 'queue_worker', message: text, details: withRun });
  }

  stop(): QueueWorkerState {
    const run = this.current;
    if (run && run.state.running) {
      if (!run.controller.signal.aborted) {
        run.controller.abort();
        this.log(run, 'warn', 'İşlem durduruluyor.');
      }
      run.state.running = false;
      run.state.phase = 'stopped';
    }
    return this.getState();
  }

  start(db: Db, config: QueueWorkerConfig = {}): QueueWorkerState {
    if (this.current && !this.current.settled) {
      throw new Error(
        this.current.state.running
          ? 'Kuyruk tarayıcısı zaten çalışıyor.'
          : 'Önceki kuyruk işlemi henüz sonlanıyor; birkaç saniye sonra yeniden deneyin.',
      );
    }

    const cookie = getAppSetting(db, 'wporg_cookie')?.trim();
    if (!cookie) {
      throw new Error(
        'WordPress.org oturum çerezi bulunamadı. Lütfen önce Ayarlar sekmesinden çerezinizi kaydedin.',
      );
    }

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

    const mode = config.mode ?? 'dry_run';
    // The audit table holds the latest run only: earlier decisions go before the
    // first row of this one is recorded. A table that cannot be cleared does not
    // stop the run; every row it then fails to record is logged as an error.
    try {
      clearQueueActions(db);
    } catch {
      // see above
    }
    const run: Run = {
      id: randomUUID(),
      db,
      controller: new AbortController(),
      engine,
      model,
      halted: false,
      settled: false,
      done: Promise.resolve(),
      state: {
        ...idleState(),
        running: true,
        phase: 'scanning',
        mode,
        runId: '',
        engine,
        model: model ?? '',
      },
    };
    run.state.runId = run.id;
    this.current = run;

    this.log(
      run,
      'info',
      `Kuyruk tarayıcısı başlatıldı (Mod: ${mode === 'apply' ? 'Canlı Uygulama' : 'Simülasyon / Dry-Run'}; ${engine}/${model ?? 'varsayılan model'}).`,
    );

    // Run async loop in background
    run.done = this.execute(run, cookie, config).finally(() => {
      run.settled = true;
    });

    return this.getState();
  }

  /** Ends the run from inside the loop: one error, and nothing more is processed. */
  private halt(run: Run, message: string, details?: unknown): void {
    run.halted = true;
    run.state.phase = 'error';
    run.state.running = false;
    run.state.error = message;
    this.log(run, 'error', message, details);
  }

  private async execute(run: Run, cookie: string, config: QueueWorkerConfig): Promise<void> {
    const { db, state } = run;
    const signal = run.controller.signal;
    const stopped = (): boolean => signal.aborted || run.halted;

    try {
      this.log(run, 'info', 'WordPress.org bekleme kuyrukları taranıyor...');
      const selected = config.targets ? new Set(config.targets) : undefined;
      const scanned = await scanQueueTargets({
        cookie,
        family: config.family ?? 'all',
        ...(selected ? { only: selected } : {}),
        signal,
        onLog: (level, text, details) => this.log(run, level, text, details),
      });

      if (stopped()) return;

      // The scan already skips unselected projects; the filter is the guarantee.
      const targets = selected
        ? scanned.filter((t) => selected.has(projectKey(t.family, t.slug)))
        : scanned;

      if (targets.length === 0) {
        this.log(run, 'info', 'İncelenecek bekleyen veya fuzzy girdisi olan proje bulunamadı.');
        state.phase = 'done';
        state.running = false;
        return;
      }

      state.targetsTotal = targets.length;
      state.rowsExpected = targets.reduce((n, t) => n + t.count, 0);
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

      for (const target of targets) {
        if (stopped()) break;

        state.currentProject = `${target.name} (${target.slug}${target.subProject ? `/${target.subProject}` : ''})`;
        state.currentQueue = target.queueUrl;
        this.log(
          run,
          'info',
          `Proje inceleniyor: ${state.currentProject} [${target.status.toUpperCase()} ~${target.count}]`,
        );

        // Rows are tracked by translation id, not by page: in `apply` mode every
        // status change removes the row from the waiting/fuzzy filter, so the
        // pages shift under the walk.
        const seen = new Set<number>();
        const leftUrls = new Set<string>();
        let currentUrl: string | undefined = target.queueUrl;
        let fetches = 0;

        while (currentUrl && !stopped()) {
          if (fetches >= MAX_FETCHES_PER_TARGET) {
            this.log(
              run,
              'warn',
              `Proje (${target.slug}) için sayfa getirme sınırına (${MAX_FETCHES_PER_TARGET}) ulaşıldı; bu kuyruk bırakılıp sonrakine geçiliyor.`,
              { target, url: currentUrl },
            );
            break;
          }
          fetches++;
          const page = await fetchQueuePage(currentUrl, cookie, signal);
          if (page.rows.length === 0) {
            if (fetches === 1 && target.count > 0) {
              const warnMsg = `Proje (${target.slug}) için ~${target.count} bekleyen bildirilmişti ancak sayfada satır bulunamadı. GlotPress arayüz şablonu değişmiş veya kuyruk temizlenmiş olabilir.`;
              this.log(run, 'warn', warnMsg, { target, url: currentUrl });
            }
            break;
          }

          const fresh = page.rows.filter((r) => !seen.has(r.translationId));
          if (fresh.length === 0) {
            // Nothing new here: this page is exhausted, move on.
            const next = page.nextPageUrl;
            if (!next || next === currentUrl || leftUrls.has(next)) break;
            leftUrls.add(currentUrl);
            currentUrl = next;
            if (pauseMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, pauseMs));
            }
            continue;
          }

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
                { target: target.slug, url: currentUrl },
              );
              return;
            }
          }

          state.rowsTotal += fresh.length;

          // Queue policy is deliberately different from the general AI judge:
          // an exact local match is actionable, while a non-matching submission
          // is either rejected or gets a translation proposal. It must not be
          // approved merely because a judge model guessed that it was fine.
          const judgeItems = fresh.map((r) => ({
            id: r.translationId,
            source: r.source,
            ...(r.sourcePlural ? { sourcePlural: r.sourcePlural } : {}),
            ...(r.context ? { context: r.context } : {}),
            translation: r.translation,
            ...(r.translationPlural ? { translationPlural: r.translationPlural } : {}),
          }));

          // First settle only what the local stores can prove. A non-match is
          // not a rejection: the submitted translation may still be correct, so
          // ask the translation path for the wording it would produce and compare
          // that wording with the submission below.
          let judgeResult = await judgeSubmissions(
            db,
            {
              projectPath: target.projectPath,
              localOnly: true,
              items: judgeItems,
            },
            {
              engine,
              model,
              agent: engine === 'opencode' ? 'wp-translator' : undefined,
              signal,
            },
          );

          const toAsk = fresh.filter((row) => {
            const judgement = judgeResult.judgements.find((item) => item.id === row.translationId);
            // Objective failures are already final. Every non-objective local
            // non-match, including a plural, must go through the AI proposal.
            return judgement?.verdict === 'unknown';
          });
          if (toAsk.length > 0) {
            const proposals = await proposeTranslations(
              db,
              {
                projectPath: target.projectPath,
                skipGlossary: true,
                items: toAsk.map((row) => ({
                  id: row.translationId,
                  source: row.source,
                  ...(row.sourcePlural ? { sourcePlural: row.sourcePlural } : {}),
                  ...(row.context ? { context: row.context } : {}),
                })),
              },
              {
                engine,
                ...(model ? { model } : {}),
                ...(engine === 'opencode' ? { agent: 'wp-translator' } : {}),
                signal,
              },
            );
            const proposalById = new Map(proposals.proposals.map((proposal) => [proposal.id, proposal]));
            judgeResult = {
              ...judgeResult,
              judgements: judgeResult.judgements.map((judgement) => {
                if (judgement.verdict !== 'unknown') return judgement;
                const row = fresh.find((candidate) => candidate.translationId === judgement.id)!;
                const proposal = proposalById.get(judgement.id);
                const same =
                  proposal?.translation === row.translation &&
                  (proposal.translationPlural ?? '') === (row.translationPlural ?? '');
                if (same) {
                  return {
                    id: judgement.id,
                    verdict: 'agreed',
                    basis: proposal?.from === 'memory' ? 'memory' : 'model',
                    reason: 'AI önerisi gönderilen çeviriyle aynı.',
                  };
                }
                return {
                  id: judgement.id,
                  verdict: 'flagged',
                  basis: proposal?.from === 'memory' ? 'memory' : 'model',
                  reason: proposal?.reason ?? 'AI önerisi gönderilen çeviriyle eşleşmedi.',
                  ...(proposal?.translation ? { proposal: proposal.translation } : {}),
                };
              }),
            };
          }

          // A model that cannot be reached will not be reachable for the next
          // page either; walking every remaining queue logging a line per row
          // only buries the cause. One error, then stop. No other provider is
          // tried: switching engines would spend quota the owner did not choose.
          if (judgeResult.unreachable) {
            this.halt(
              run,
              `Model ulaşılamıyor (${engine}/${model ?? 'varsayılan model'}): ${judgeResult.unreachable}. Çalışma durduruldu.`,
              { engine, model, reason: judgeResult.unreachable, project: target.slug },
            );
            return;
          }

          const judgementMap = new Map(judgeResult.judgements.map((j) => [j.id, j]));

          let sent = false;
          for (const row of fresh) {
            if (stopped()) break;

            seen.add(row.translationId);
            state.rowsProcessed++;
            const judgement = judgementMap.get(row.translationId);
            const requestSent = await this.decide(run, {
              row,
              target,
              judgement,
              setStatusUrl: page.setStatusUrl,
              saveUrl: page.saveUrl,
              cookie,
              autoApprove,
              autoReject,
              autoUpdate,
            });
            sent = sent || requestSent;

            // Small pause between row actions
            if (pauseMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, Math.min(pauseMs, 200)));
            }
          }

          if (stopped()) break;

          // A page on which something was sent to translate.wordpress.org has
          // lost those rows from the filter, so the rows that followed have moved
          // up into it: fetch the same page again (rows already seen are skipped).
          // Otherwise nothing moved and the next link is still right.
          if (sent) {
            if (pauseMs > 0) {
              await new Promise((resolve) => setTimeout(resolve, pauseMs));
            }
            continue;
          }
          const next = page.nextPageUrl;
          if (!next || next === currentUrl || leftUrls.has(next)) break;
          leftUrls.add(currentUrl);
          currentUrl = next;
          if (pauseMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, pauseMs));
          }
        }

        state.targetsCompleted++;
        if (pauseMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, pauseMs));
        }
      }

      if (!stopped()) {
        state.phase = 'done';
        state.running = false;
        this.log(
          run,
          'success',
          `Tarama tamamlandı! ${state.approved} onay, ${state.rejected} ret, ${state.updated} öneriyle güncelleme, ${state.skipped} kararsız/atlandı (${state.alreadyApproved} zaten onaylı, ${state.alreadyRejected} zaten reddedilmiş).`,
        );
      }
    } catch (err: unknown) {
      if (!signal.aborted && !run.halted) {
        const msg = errorText(err);
        state.phase = 'error';
        state.running = false;
        state.error = msg;
        this.log(run, 'error', `Beklenmeyen hata: ${msg}`);
      }
    } finally {
      if (signal.aborted) {
        state.phase = 'stopped';
        state.running = false;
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
      setStatusUrl,
      approveNonce: row.approveNonce,
      rejectNonce: row.rejectNonce,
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

    /** The POST's outcome. An aborted request may or may not have been applied. */
    const post = async (
      status: 'current' | 'rejected',
      nonce: string,
    ): Promise<{ error?: string; indeterminate?: boolean }> => {
      sent = true;
      try {
        await setTranslationStatus(setStatusUrl, row.translationId, status, nonce, cookie, signal);
        return {};
      } catch (err: unknown) {
        return { error: errorText(err), ...(signal.aborted ? { indeterminate: true } : {}) };
      }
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
          } else if (outcome.indeterminate) {
            this.log(
              run,
              'warn',
              `? ONAY BELİRSİZ (${row.translationId}): işlem durdurulurken istek uçuştaydı; sunucu uygulamış olabilir, GlotPress'te kontrol edin.`,
              { ...logDetails, action: 'approve_indeterminate', error: outcome.error },
            );
            audit('approve_indeterminate', outcome.error);
          } else {
            this.log(run, 'error', `Onaylanamadı (${row.translationId}): ${outcome.error}`, {
              ...logDetails,
              action: 'approve_error',
              error: outcome.error,
            });
            audit('approve_error', outcome.error);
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
        const usable = proposal !== undefined && proposal !== row.translation;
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
        } else if (!row.saveNonce) {
          const errMsg = `Satır #${row.translationId} güncellenemedi: GlotPress kaydetme noncesi bulunamadı. Oturum süresi dolmuş veya arayüz şablonu değişmiş olabilir.`;
          this.log(run, 'error', errMsg, { ...logDetails, proposal, action: 'update_failed' });
          audit('update_failed', 'kaydetme noncesi bulunamadı');
        } else {
          let error: string | undefined;
          sent = true;
          try {
            await submitTranslation(input.saveUrl, row.originalId, proposal, row.saveNonce, cookie, signal);
          } catch (err: unknown) {
            error = errorText(err);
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
          } else if (signal.aborted) {
            this.log(
              run,
              'warn',
              `? GÜNCELLEME BELİRSİZ (${row.translationId}): işlem durdurulurken istek uçuştaydı; sunucu uygulamış olabilir, GlotPress'te kontrol edin.`,
              { ...logDetails, proposal, action: 'update_indeterminate', error },
            );
            audit('update_indeterminate', error);
          } else {
            this.log(run, 'error', `Güncellenemedi (${row.translationId}): ${error}`, {
              ...logDetails,
              proposal,
              action: 'update_error',
              error,
            });
            audit('update_error', error);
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
          } else if (outcome.indeterminate) {
            this.log(
              run,
              'warn',
              `? RET BELİRSİZ (${row.translationId}): işlem durdurulurken istek uçuştaydı; sunucu uygulamış olabilir, GlotPress'te kontrol edin.`,
              { ...logDetails, action: 'reject_indeterminate', error: outcome.error },
            );
            audit('reject_indeterminate', outcome.error);
          } else {
            this.log(run, 'error', `Reddedilemedi (${row.translationId}): ${outcome.error}`, {
              ...logDetails,
              action: 'reject_error',
              error: outcome.error,
            });
            audit('reject_error', outcome.error);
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

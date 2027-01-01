import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import type { Db } from '../db/open.ts';
import { listAiAgents, updateAiAgent, MAX_LANES, isLaneCount } from '../db/aiSettings.ts';
import { applyGlossary } from '../glossary/match.ts';
import { judgeSubmissions, type JudgeRequest } from './judge.ts';
import { proposeTranslations, type ProposeRequest } from './propose.ts';
import { activeJobCount, hasActiveJobs, readJob, startJob } from './jobs.ts';
import {
  clearMemory,
  memoryFacets,
  MEMORY_VERDICTS,
  type MemoryFilter,
  type MemoryVerdict,
  deleteMemoryEntries,
  deleteMemoryEntry,
  listMemoryEntries,
  memoryCounts,
  type Kind,
} from '../ai/memory.ts';
import { LOG_CATEGORIES, clearSystemLogs, listSystemLogs, logMessage, type LogLevel } from '../db/logs.ts';
import { getBrandNames, saveBrandNames } from './brandNames.ts';
import { badRequest, HttpError, inBatches, isLogged, statusOf } from './errors.ts';
import { getAppSetting, setAppSetting } from '../db/appSettings.ts';
import {
  searchMultiProjectUnits,
  getMultiReplaceProgress,
  startMultiReplace,
  type MultiSearchQuery,
  type MultiReplaceExecuteRequest,
} from './multiReplace.ts';
import { exportProject } from '../project/export.ts';
import { publishProjectToWporg, verifyWporgSession } from '../wporg/publish.ts';
import { parseQueueWorkerConfig, queueWorkerManager } from '../wporg/queueWorker.ts';
import { listQueueActions } from '../wporg/queueActions.ts';
import { scanQueueTargets, summarizeProjects } from '../wporg/scanner.ts';
import { onConnectionRetry, onRateLimited } from '../wporg/limiter.ts';
import { RateLimitHalt } from '../wporg/rateLimit.ts';
import { parseCompletionConfig, completionWorkerManager, sweepTemporaryProjects } from '../wporg/completionWorker.ts';
import { COMPLETION_SCOPES } from '../wporg/completionScan.ts';
import { PROJECT_STATUSES, readPipeline, resetInterruptedRun, type PipelineKind, type ProjectStatus } from '../db/pipeline.ts';
import { parseResumeConfig } from '../wporg/resume.ts';
import {
  listPolyglotsRequests,
  savePolyglotsNote,
  scanPolyglotsRequests,
  type PolyglotsScanResult,
} from '../wporg/polyglots.ts';
import {
  copyMemoryToTerms,
  copyMemoryToTermsAi,
  createEntry,
  deleteEntries,
  deleteEntry,
  entryContexts,
  entryIdsFor,
  entrySources,
  PROVENANCES,
  searchGlossary,
  setIgnored,
  setPosBulk,
  updateEntry,
  type EntryTarget,
  type GlossaryQuery,
  type NewEntry,
} from './glossary.ts';
import {
  addUnitsToGlossary,
  bulkSetState,
  listProjects,
  listUnits,
  replaceInTranslations,
  unitIdsFor,
  recomputeBlockedIfRulesChanged,
  overrideCheck,
  saveUnit,
  unitDetail,
  type BulkTarget,
  type QueueView,
  type UnitFilter,
} from './review.ts';
import { addProject, bulkApprove, importSourcesToProjects, ownWork, reloadProject, removeProject } from './projects.ts';
import {
  startTranslation,
  stopTranslation,
  translateProgress,
  type Engine,
  type TranslateScope,
} from './translate.ts';
import {
  createTag,
  deleteTag,
  listStyleRules,
  listTagUsage,
  mergeTags,
  previewMerge,
  renameTag,
  saveStyleRule,
  type MergePolicy,
  type MergeTarget,
} from './tags.ts';
import {
  addSource,
  bulkTagSources,
  listSources,
  normaliseProjectUrl,
  refreshSourcesStats,
  removeSources,
  reorderSources,
  setSourceTags,
  startSync,
  stopSync,
  syncProgress,
  updateSourceStats,
  verifyProjectUrl,
} from './sources.ts';

export interface ServerOptions {
  db: Db;
  port?: number;
  /** Built panel to serve at `/`. Omitted during development, when Vite serves it. */
  panelDir?: string;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

/**
 * The panel's back end.
 *
 * Bound to localhost only. There is no authentication because there are no
 * users — binding elsewhere would put an unauthenticated database on the
 * network, so it does not.
 */
export function startServer(options: ServerOptions): ReturnType<typeof createServer> {
  // One-off after a quality-rule change; a no-op once the marker matches.
  recomputeBlockedIfRulesChanged(options.db);
  // Temporary projects a crashed completer run left behind, and its progress
  // record (never while a run of this process is still going).
  if (!completionWorkerManager.isActive()) {
    sweepTemporaryProjects(options.db);
    resetInterruptedRun(options.db, 'completion');
  }
  if (!queueWorkerManager.isActive()) resetInterruptedRun(options.db, 'queue');
  // Every 429 is recorded, so the site's real limit can be measured.
  onRateLimited(({ method, path, waitMs }) =>
    logMessage(options.db, {
      level: 'warn',
      category: 'glotpress',
      message: `translate.wordpress.org istek sınırı (HTTP 429): ${method} ${path}; tüm istekler ${Math.round(waitMs / 1000)} sn bekletiliyor.`,
      details: { method, path, waitMs },
    }),
  );
  onConnectionRetry(({ path, code, waitMs }) =>
    logMessage(options.db, {
      level: 'warn',
      category: 'glotpress',
      message: `translate.wordpress.org bağlantısı koptu (${code}): ${path}; ${Math.round(waitMs / 1000)} sn sonra yeniden denenecek.`,
      details: { path, code, waitMs },
    }),
  );
  const server = createServer((request, response) => {
    handle(options, request, response).catch((error: unknown) => {
      if (response.headersSent) return void response.end();
      fail(response, error, 500);
    });
  });

  server.listen(options.port ?? 4173, '127.0.0.1');
  return server;
}

async function handle(
  options: ServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://localhost');
  const route = url.pathname;

  if (route.startsWith('/api/')) {
    if (cors(request, response)) return;
    return api(options, request, response, url);
  }
  if (options.panelDir) return serveStatic(options.panelDir, route, response);

  send(response, 404, { error: 'Not found' });
}

/**
 * The one page outside this server that may talk to it from a browser.
 *
 * The userscript that walks the pending queues runs in that page's own context,
 * so its requests to 127.0.0.1 carry that origin and the browser refuses them
 * without these headers. Exactly that origin is answered and no other: a header
 * written for every origin would put an unauthenticated database behind whatever
 * page the owner happens to have open.
 */
export const ALLOWED_ORIGIN = 'https://translate.wordpress.org';

/**
 * Answer the browser's side of a cross-origin call. True when the request was a
 * preflight and is now answered, so there is nothing left to route.
 */
export function cors(request: IncomingMessage, response: ServerResponse): boolean {
  const allowed = request.headers.origin === ALLOWED_ORIGIN;
  if (allowed) {
    response.setHeader('access-control-allow-origin', ALLOWED_ORIGIN);
    // The answer differs by origin, and a cache that does not know that would
    // hand the header to a page it was never written for.
    response.setHeader('vary', 'Origin');
  }

  if ((request.method ?? 'GET') !== 'OPTIONS') return false;

  // A public page reaching 127.0.0.1 is a private-network request. Chrome asks
  // about it on the preflight and refuses the real request unless the preflight
  // grants it — and that refusal happens in the browser, so without this the
  // request never reaches this process and leaves no trace here at all.
  if (allowed && request.headers['access-control-request-private-network'] === 'true') {
    response.setHeader('access-control-allow-private-network', 'true');
  }

  response.writeHead(204, {
    'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'access-control-max-age': '600',
  });
  response.end();
  return true;
}

async function api(
  options: ServerOptions,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
): Promise<void> {
  const { db } = options;
  const route = url.pathname;
  const method = request.method ?? 'GET';

  if (method === 'GET' && route === '/api/projects') {
    return send(response, 200, listProjects(db));
  }

  const units = /^\/api\/projects\/(\d+)\/units$/.exec(route);
  if (method === 'GET' && units) {
    return send(response, 200, listUnits(db, Number(units[1]), readFilter(url)));
  }

  const exportMatch = /^\/api\/projects\/(\d+)\/export$/.exec(route);
  if (method === 'GET' && exportMatch) {
    const result = exportProject(db, Number(exportMatch[1]));
    response.writeHead(200, {
      'content-type': 'text/x-gettext-translation; charset=utf-8',
      'content-disposition': 'attachment; filename="tr.po"',
      'x-exported': String(result.exported),
      'x-withheld': String(result.withheld),
    });
    return void response.end(result.po);
  }

  const publishMatch = /^\/api\/projects\/(\d+)\/publish$/.exec(route);
  if (method === 'POST' && publishMatch) {
    try {
      const body = (await readJson(request)) as {
        ids?: number[];
        filter?: string;
        status?: 'current' | 'waiting';
      };
      const projectId = Number(publishMatch[1]);
      // A filter that is not a string is a malformed request, not "the whole project".
      if (body.filter !== undefined && typeof body.filter !== 'string') {
        throw badRequest('filter bir metin olmalı.');
      }
      let unitIds: number[] | undefined;
      if (body.ids !== undefined) {
        unitIds = readIds(body.ids);
      } else if (body.filter) {
        unitIds = unitIdsFor(db, projectId, readFilter(new URL(`http://x/?${body.filter}`)));
      }
      const result = await publishProjectToWporg(db, projectId, {
        unitIds,
        status: body.status,
      });
      // Only approved, unblocked rows are ever sent; say how many of the selection were not.
      const message =
        unitIds && result.withheld > 0
          ? `${result.message} (Seçilen ${unitIds.length} satırdan ${result.withheld} tanesi onaylı olmadığı ya da engelli olduğu için gönderilmedi.)`
          : result.message;
      return send(response, 200, { ...result, message });
    } catch (err: unknown) {
      return fail(response, err, 400);
    }
  }

  const detail = /^\/api\/units\/(\d+)\/detail$/.exec(route);
  if (method === 'GET' && detail) {
    return send(response, 200, unitDetail(db, Number(detail[1])));
  }

  const save = /^\/api\/units\/(\d+)$/.exec(route);
  if (method === 'POST' && save) {
    const body = (await readJson(request)) as {
      msgstr?: string;
      msgstrPlural?: string;
      approve?: boolean;
    };
    const { approve, ...edit } = body;
    return send(response, 200, saveUnit(db, Number(save[1]), edit, approve === true));
  }

  const override = /^\/api\/units\/(\d+)\/override$/.exec(route);
  if (method === 'POST' && override) {
    const body = (await readJson(request)) as { rule: string; reason: string };
    overrideCheck(db, Number(override[1]), body.rule, body.reason);
    return send(response, 200, { ok: true });
  }

  if (method === 'GET' && route === '/api/tags') return send(response, 200, listTagUsage(db));

  if (route === '/api/sources') {
    if (method === 'GET') return send(response, 200, listSources(db));
    if (method === 'POST') {
      const body = (await readJson(request)) as { url: string; tagIds?: number[]; label?: string };
      const url = normaliseProjectUrl(body.url);
      await verifyProjectUrl(url);
      const id = addSource(db, url, body.tagIds ?? [], body.label?.trim() || undefined);
      try {
        await updateSourceStats(db, id, url);
      } catch (err) {
        console.warn('İlk GlotPress istatistiği çekilemedi:', err);
      }
      // Its entries enter Terim Bankası now: the same job the "eşitle" button runs
      // for picked sources. Behind a running sync it waits in line (`queued`).
      const sync = startSync(db, [id]);
      return send(response, 200, { id, queued: sync.queued.includes(id), sync });
    }
  }

  const source = /^\/api\/sources\/(\d+)$/.exec(route);
  if (method === 'DELETE' && source) {
    removeSources(db, [Number(source[1])]);
    return send(response, 200, { ok: true });
  }

  if (method === 'POST' && route === '/api/sources/bulk-delete') {
    const body = (await readJson(request)) as { ids: number[] };
    return send(response, 200, { removed: removeSources(db, readIds(body.ids)) });
  }

  if (method === 'POST' && route === '/api/sources/bulk-tags') {
    const body = (await readJson(request)) as { ids: number[]; add?: number[]; remove?: number[] };
    const change: { add?: number[]; remove?: number[] } = {};
    if (body.add) change.add = readIds(body.add, 'add');
    if (body.remove) change.remove = readIds(body.remove, 'remove');
    return send(response, 200, { changed: bulkTagSources(db, readIds(body.ids), change) });
  }

  const sourceTags = /^\/api\/sources\/(\d+)\/tags$/.exec(route);
  if (method === 'POST' && sourceTags) {
    const body = (await readJson(request)) as { tagIds: number[] };
    setSourceTags(db, Number(sourceTags[1]), readIds(body.tagIds, 'tagIds'));
    return send(response, 200, { ok: true });
  }

  if (method === 'POST' && route === '/api/sources/reorder') {
    const body = (await readJson(request)) as { ids: number[] };
    reorderSources(db, readIds(body.ids));
    return send(response, 200, { ok: true });
  }

  if (method === 'POST' && route === '/api/sources/import-to-projects') {
    const body = (await readJson(request)) as { ids: number[] };
    return send(response, 200, await importSourcesToProjects(db, readIds(body.ids ?? [])));
  }

  if (method === 'POST' && route === '/api/sources/stats') {
    const body = (await readJson(request)) as { ids?: number[] };
    const result = await refreshSourcesStats(db, optionalIds(body.ids));
    return send(response, 200, result);
  }

  if (method === 'POST' && route === '/api/sources/sync/stop') {
    return send(response, 200, { stopped: stopSync(), progress: syncProgress() });
  }

  if (route === '/api/sources/sync') {
    if (method === 'POST') {
      const body = (await readJson(request)) as { ids?: number[] };
      return send(response, 200, startSync(db, optionalIds(body.ids)));
    }
    if (method === 'GET') return send(response, 200, syncProgress());
  }

  // Answered without touching the database or a model: it exists so a caller can
  // tell "the tool is not running" from "the tool refused", up front.
  if (method === 'GET' && route === '/api/health') {
    return send(response, 200, { ok: true });
  }

  // Judging and proposing hand back a ticket rather than holding the request open.
  // The caller reaches this through a browser extension's background worker, which
  // Chrome puts to sleep: a request held for a minute dies with it and the answer
  // is lost, where a ticket survives being disconnected from.
  if (method === 'POST' && route === '/api/judge') {
    const body = (await readJson(request)) as unknown as JudgeRequest & Engines;
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return send(response, 400, { error: 'items is required and must not be empty.' });
    }
    const { engine, model, agent, ...judge } = body;
    return send(response, 200, {
      job: startJob(
        () => judgeSubmissions(db, judge, engines({ engine, model, agent })),
        jobFailure(db, 'judge'),
      ),
    });
  }

  const job = /^\/api\/jobs\/([0-9a-f-]{36})$/.exec(route);
  if (job && method === 'GET') {
    const state = readJob(job[1]!);
    if (!state) return send(response, 404, { error: 'Bu fiş yok ya da yanıtı çoktan alındı.' });
    return send(response, 200, state);
  }

  if (method === 'POST' && route === '/api/propose') {
    const body = (await readJson(request)) as unknown as ProposeRequest & Engines;
    if (!Array.isArray(body.items) || body.items.length === 0) {
      return send(response, 400, { error: 'items is required and must not be empty.' });
    }
    const { engine, model, agent, ...propose } = body;
    return send(response, 200, {
      job: startJob(
        () => proposeTranslations(db, propose, engines({ engine, model, agent })),
        jobFailure(db, 'propose'),
      ),
    });
  }

  if (method === 'GET' && route === '/api/glossary') {
    return send(response, 200, searchGlossary(db, readGlossaryQuery(url)));
  }

  if (method === 'POST' && route === '/api/glossary') {
    return send(response, 200, createEntry(db, (await readJson(request)) as unknown as NewEntry));
  }

  if (method === 'POST' && route === '/api/glossary/bulk-delete') {
    const body = (await readJson(request)) as { ids?: number[]; filter?: string };
    // Picked ids, or everything the filter selects (resolved here, not by the panel).
    const ids = entryIdsFor(db, readGlossaryTarget(body), 'term');
    // In slices, all or nothing, so no one statement carries an unbounded list.
    const removed = db.transaction(() =>
      inBatches(ids).reduce((sum, slice) => sum + deleteEntries(db, slice).removed, 0),
    )();
    return send(response, 200, { removed });
  }

  // Terim Bankası rows can be ignored (never deleted) and switched back on.
  if (method === 'POST' && route === '/api/glossary/ignore') {
    const body = (await readJson(request)) as { ids?: number[]; filter?: string; ignored?: boolean };
    if (typeof body.ignored !== 'boolean') throw badRequest('ignored true ya da false olmalı.');
    const ids = entryIdsFor(db, readGlossaryTarget(body), 'memory');
    return send(response, 200, setIgnored(db, ids, body.ignored));
  }

  // The part of speech of Sözlük rows, for picked rows or a whole filter.
  if (method === 'POST' && route === '/api/glossary/set-pos') {
    const body = (await readJson(request)) as { ids?: number[]; filter?: string; pos?: string };
    if (typeof body.pos !== 'string') throw badRequest('pos gerekli.');
    return send(response, 200, setPosBulk(db, entryIdsFor(db, readGlossaryTarget(body), 'term'), body.pos));
  }

  if (method === 'POST' && route === '/api/glossary/copy-from-memory') {
    const body = (await readJson(request)) as {
      ids?: number[];
      filter?: string;
      pos?: string;
      engine?: string;
      model?: string;
      agent?: string;
    };
    const ids = entryIdsFor(db, readGlossaryTarget(body), 'memory');
    // `ai` asks the chosen tool for each row's part of speech; `auto` is the rule-based heuristic.
    if (body.pos === 'ai') {
      return send(response, 200, await copyMemoryToTermsAi(db, ids, engines(body as Engines)));
    }
    return send(response, 200, copyMemoryToTerms(db, ids, body.pos ?? 'noun'));
  }

  const entry = /^\/api\/glossary\/(\d+)$/.exec(route);
  if (entry) {
    if (method === 'GET') {
      const id = Number(entry[1]);
      return send(response, 200, { sources: entrySources(db, id), contexts: entryContexts(db, id) });
    }
    if (method === 'POST') {
      const body = (await readJson(request)) as {
        translation: string;
        translationPlural?: string;
        note?: string;
        pos?: string;
        sourceText?: string;
        sourcePlural?: string;
      };
      return send(
        response,
        200,
        updateEntry(
          db,
          Number(entry[1]),
          body.translation,
          body.translationPlural,
          body.note,
          body.pos,
          body.sourceText,
          body.sourcePlural,
        ),
      );
    }
    if (method === 'DELETE') {
      return send(response, 200, deleteEntry(db, Number(entry[1])));
    }
  }

  if (method === 'POST' && route === '/api/tags') {
    const body = (await readJson(request)) as { name: string };
    return send(response, 200, { id: createTag(db, requireString(body.name, 'name')) });
  }

  const tag = /^\/api\/tags\/(\d+)$/.exec(route);
  if (method === 'POST' && tag) {
    const body = (await readJson(request)) as { name: string };
    renameTag(db, Number(tag[1]), requireString(body.name, 'name'));
    return send(response, 200, { ok: true });
  }
  if (method === 'DELETE' && tag) {
    return send(response, 200, { ok: true, ...deleteTag(db, Number(tag[1])) });
  }

  if (method === 'POST' && route === '/api/tags/merge') {
    // `from` is one id or a list; `to` an existing tag id, or `newName` a tag
    // the merge creates empty and uses as the target.
    const body = (await readJson(request)) as {
      from: number | number[];
      to?: number;
      newName?: string;
      policy?: MergePolicy;
      preview?: boolean;
    };
    const from = readIds(Array.isArray(body.from) ? body.from : [body.from], 'from');
    let to: MergeTarget;
    if (typeof body.newName === 'string' && body.to === undefined) {
      to = { name: body.newName };
    } else if (Number.isInteger(body.to) && body.newName === undefined) {
      to = body.to as number;
    } else {
      throw badRequest('Hedef için ya etiket numarası (to) ya da yeni ad (newName) verin.');
    }
    if (body.policy !== undefined && body.policy !== 'keep-target' && body.policy !== 'take-source') {
      throw badRequest('Geçersiz birleştirme ilkesi.');
    }
    return send(
      response,
      200,
      body.preview ? previewMerge(db, from, to, body.policy) : mergeTags(db, from, to, body.policy),
    );
  }

  if (route === '/api/style-rules') {
    if (method === 'GET') return send(response, 200, listStyleRules(db));
    if (method === 'POST') {
      const body = (await readJson(request)) as { tagId: number | null; body: string };
      saveStyleRule(db, body.tagId, body.body);
      return send(response, 200, { ok: true });
    }
  }

  if (route === '/api/settings/ai') {
    if (method === 'GET') return send(response, 200, { agents: listAiAgents(db) });
    if (method === 'POST') {
      const body = (await readJson(request)) as {
        agents?: Array<{
          id: string;
          model?: string;
          enabled?: boolean;
          command?: string;
          bashSample?: string;
          lanes?: number;
        }>;
      };
      if (Array.isArray(body.agents)) {
        // Checked for every tool before any is stored.
        if (body.agents.some((agent) => agent.lanes !== undefined && !isLaneCount(agent.lanes))) {
          throw badRequest(`Eşzamanlı worker sayısı 1 ile ${MAX_LANES} arasında bir tam sayı olmalı.`);
        }
        for (const agent of body.agents) {
          updateAiAgent(db, agent.id, agent);
        }
      }
      return send(response, 200, { ok: true, agents: listAiAgents(db) });
    }
  }

  if (route === '/api/settings/brands') {
    if (method === 'GET') return send(response, 200, getBrandNames(db));
    if (method === 'POST') {
      const body = (await readJson(request)) as { names?: unknown } | null;
      return send(response, 200, { ok: true, ...saveBrandNames(db, body?.names) });
    }
  }

  if (route === '/api/settings/wporg') {
    if (method === 'GET') {
      return send(response, 200, { cookie: getAppSetting(db, 'wporg_cookie') ?? '' });
    }
    if (method === 'POST') {
      const body = (await readJson(request)) as { cookie?: string };
      setAppSetting(db, 'wporg_cookie', body.cookie ?? '');
      return send(response, 200, { ok: true });
    }
  }

  if (method === 'POST' && route === '/api/settings/wporg/verify') {
    const body = (await readJson(request)) as { cookie?: string } | null;
    const cookieToTest = body?.cookie?.trim() || getAppSetting(db, 'wporg_cookie') || '';
    const result = await verifyWporgSession(cookieToTest);
    return send(response, 200, result);
  }

  if (route === '/api/queue-worker/status' && method === 'GET') {
    return send(response, 200, queueWorkerManager.getState());
  }

  if (route === '/api/queue-worker/actions' && method === 'GET') {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    return send(
      response,
      200,
      listQueueActions(db, {
        action: url.searchParams.get('action') || undefined,
        limit: readCount(url, 'limit', MAX_PAGE) || 100,
        offset: readCount(url, 'offset') ?? 0,
      }),
    );
  }

  if (route === '/api/queue-worker/start' && method === 'POST') {
    try {
      const body = parseQueueWorkerConfig(await readJson(request));
      const state = queueWorkerManager.start(db, body);
      return send(response, 200, state);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return send(response, 400, { error: message });
    }
  }

  if (route === '/api/queue-worker/resume' && method === 'POST') {
    try {
      const body = parseResumeConfig(await readJson(request));
      return send(response, 200, queueWorkerManager.resume(db, body));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return send(response, 400, { error: message });
    }
  }

  if (route === '/api/queue-worker/stop' && method === 'POST') {
    return send(response, 200, queueWorkerManager.stop());
  }

  if (route === '/api/queue-worker/scan/stop' && method === 'POST') {
    const wasScanning = queueScan !== null;
    queueScan?.abort();
    return send(response, 200, { stopped: wasScanning });
  }

  if (route === '/api/queue-worker/scan' && method === 'POST') {
    if (queueScan) return send(response, 400, { error: 'Bir tarama zaten sürüyor.' });
    if (queueWorkerManager.getState().running) {
      return send(response, 400, { error: 'Kuyruk incelemesi çalışırken önizleme taranamaz.' });
    }
    const scan = new AbortController();
    queueScan = scan;
    try {
      const cookie = getAppSetting(db, 'wporg_cookie')?.trim();
      if (!cookie) {
        return send(response, 400, { error: 'WordPress.org oturum çerezi tanımlı değil.' });
      }
      const body = ((await readJson(request)) as { family?: unknown }) ?? {};
      const family = parseQueueWorkerConfig({ family: body.family ?? 'all' }).family;
      const targets = await scanQueueTargets({
        cookie,
        family,
        signal: scan.signal,
        onLog: (level, message, details) => logMessage(db, { level, category: 'queue_worker', message, details }),
      });
      return send(response, 200, {
        targets,
        ...summarizeProjects(targets),
        ...(scan.signal.aborted ? { cancelled: true } : {}),
      });
    } catch (err: unknown) {
      if (scan.signal.aborted) {
        return send(response, 200, { targets: [], ...summarizeProjects([]), cancelled: true });
      }
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof RateLimitHalt) logMessage(db, { level: 'error', category: 'queue_worker', message });
      return send(response, 400, { error: message });
    } finally {
      queueScan = null;
    }
  }

  if (route === '/api/completion/status' && method === 'GET') {
    return send(response, 200, completionWorkerManager.getState());
  }

  if (route === '/api/completion/start' && method === 'POST') {
    try {
      const body = parseCompletionConfig(await readJson(request));
      return send(response, 200, completionWorkerManager.start(db, body));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return send(response, err instanceof HttpError ? err.status : 400, { error: message });
    }
  }

  if (route === '/api/completion/resume' && method === 'POST') {
    try {
      const body = parseResumeConfig(await readJson(request));
      return send(response, 200, completionWorkerManager.resume(db, body));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return send(response, err instanceof HttpError ? err.status : 400, { error: message });
    }
  }

  const pipeline = /^\/api\/pipeline\/(completion|queue)$/.exec(route);
  if (pipeline && method === 'GET') {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const status = url.searchParams.get('status') || undefined;
    if (status && !(PROJECT_STATUSES as readonly string[]).includes(status)) {
      return send(response, 400, { error: `Bilinmeyen status; beklenen: ${PROJECT_STATUSES.join(', ')}.` });
    }
    return send(
      response,
      200,
      readPipeline(db, pipeline[1] as PipelineKind, {
        status: status as ProjectStatus | undefined,
        limit: readCount(url, 'limit', MAX_PAGE) || 50,
        offset: readCount(url, 'offset') ?? 0,
      }),
    );
  }

  if (route === '/api/completion/stop' && method === 'POST') {
    return send(response, 200, completionWorkerManager.stop());
  }

  if (route === '/api/completion/scan/stop' && method === 'POST') {
    return send(response, 200, { stopped: completionWorkerManager.stopScan() });
  }

  if (route === '/api/completion/projects' && method === 'GET') {
    return send(response, 200, completionWorkerManager.getList());
  }

  if (route === '/api/completion/scan' && method === 'POST') {
    try {
      const body = ((await readJson(request)) as { family?: unknown; pauseMs?: unknown; backoffMs?: unknown }) ?? {};
      const requested = body.family ?? 'all';
      const family = COMPLETION_SCOPES.find((scope) => scope === requested);
      if (!family) {
        return send(response, 400, { error: `Bilinmeyen family; beklenen: ${COMPLETION_SCOPES.join(', ')}.` });
      }
      const timing = parseCompletionConfig({
        ...(body.pauseMs !== undefined ? { pauseMs: body.pauseMs } : {}),
        ...(body.backoffMs !== undefined ? { backoffMs: body.backoffMs } : {}),
      });
      const scan = completionWorkerManager.startScan(db, {
        family,
        ...(timing.pauseMs !== undefined ? { pauseMs: timing.pauseMs } : {}),
        ...(timing.backoffMs !== undefined ? { backoffMs: timing.backoffMs } : {}),
      });
      return send(response, 202, { scan });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return send(response, err instanceof HttpError ? err.status : 400, { error: message });
    }
  }

  if (route === '/api/polyglots' && method === 'GET') {
    return send(response, 200, listPolyglotsRequests(db));
  }

  if (route === '/api/polyglots/note' && method === 'POST') {
    const body = await readJson(request);
    if (typeof body.note !== 'string') {
      return send(response, 400, { error: 'note bir metin olmalı.' });
    }
    const note = savePolyglotsNote(db, body.note);
    return send(response, 200, { ok: true, note });
  }

  if (route === '/api/polyglots/scan' && method === 'POST') {
    const body = await readJson(request);
    const pauseMs = body.pauseMs;
    const backoffMs = body.backoffMs;
    if (pauseMs !== undefined && (typeof pauseMs !== 'number' || !Number.isFinite(pauseMs) || pauseMs < 0)) {
      return send(response, 400, { error: 'pauseMs sıfır veya pozitif bir sayı olmalı.' });
    }
    if (backoffMs !== undefined && (typeof backoffMs !== 'number' || !Number.isFinite(backoffMs) || backoffMs < 0)) {
      return send(response, 400, { error: 'backoffMs sıfır veya pozitif bir sayı olmalı.' });
    }

    let inFlight = polyglotsScans.get(db);
    if (!inFlight) {
      inFlight = scanPolyglotsRequests(db, {
        ...(pauseMs !== undefined ? { pauseMs } : {}),
        ...(backoffMs !== undefined ? { backoffMs } : {}),
      }).finally(() => {
        if (polyglotsScans.get(db) === inFlight) polyglotsScans.delete(db);
      });
      polyglotsScans.set(db, inFlight);
    }

    try {
      return send(response, 200, await inFlight);
    } catch (err: unknown) {
      return fail(response, err, 502);
    }
  }

  if (route === '/api/app-status' && method === 'GET') {
    const queueState = queueWorkerManager.getState();
    const translationRunning = translateProgress().running;
    const syncRunning = syncProgress().running;
    const completionRunning = completionWorkerManager.getState().running;
    const completionScanning = completionWorkerManager.getScanState().running;
    const busy =
      hasActiveJobs() || queueState.running || completionRunning || completionScanning || translationRunning || syncRunning;
    return send(response, 200, {
      busy,
      activeJobs: activeJobCount(),
      queueRunning: queueState.running,
      completionRunning,
      completionScanning,
      translationRunning,
      syncRunning,
    });
  }

  if (route === '/api/memory') {
    if (method === 'GET') {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const limit = readCount(url, 'limit', MAX_PAGE) || 50;
      const offset = readCount(url, 'offset') ?? 0;
      const filter = readMemoryFilter((name) => url.searchParams.get(name) ?? undefined);
      const result = listMemoryEntries(db, { ...filter, limit, offset });
      return send(response, 200, { ...result, counts: memoryCounts(db), facets: memoryFacets(db) });
    }
  }

  const memoryItem = /^\/api\/memory\/(\d+)$/.exec(route);
  if (memoryItem && method === 'DELETE') {
    const id = Number(memoryItem[1]);
    return send(response, 200, { deleted: deleteMemoryEntry(db, id) });
  }

  if (route === '/api/memory/delete' && method === 'POST') {
    const body = (await readJson(request)) as { ids?: number[]; all?: boolean } & Record<string, unknown>;
    if (body.all) {
      // "All" means everything the same filters would list; no filter, no restriction.
      const filter = readMemoryFilter((name) => {
        const value = body[name];
        return typeof value === 'string' ? value : value === true ? '1' : undefined;
      });
      return send(response, 200, { deleted: clearMemory(db, filter) });
    }
    return send(response, 200, { deleted: deleteMemoryEntries(db, readIds(body.ids ?? [])) });
  }

  if (route === '/api/logs') {
    if (method === 'GET') {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const level = (url.searchParams.get('level') as LogLevel) || undefined;
      const category = url.searchParams.get('category') || undefined;
      const search = url.searchParams.get('search') || undefined;
      const limit = readCount(url, 'limit', MAX_PAGE) || 100;
      const offset = readCount(url, 'offset') ?? 0;
      const dateFrom = url.searchParams.get('dateFrom') || undefined;
      const dateTo = url.searchParams.get('dateTo') || undefined;
      return send(response, 200, {
        ...listSystemLogs(db, { level, category, search, dateFrom, dateTo, limit, offset }),
        categories: LOG_CATEGORIES,
      });
    }
    if (method === 'DELETE') {
      return send(response, 200, { deleted: clearSystemLogs(db) });
    }
  }

  if (method === 'POST' && route === '/api/projects') {
    const body = (await readJson(request)) as { url: string; tagIds?: number[] };
    try {
      return send(
        response,
        200,
        await addProject(db, requireString(body.url, 'url'), readIds(body.tagIds ?? [], 'tagIds')),
      );
    } catch (err: unknown) {
      return fail(response, err, 400);
    }
  }

  const project = /^\/api\/projects\/(\d+)$/.exec(route);
  if (method === 'DELETE' && project) {
    removeProject(db, Number(project[1]));
    return send(response, 200, { ok: true });
  }

  const translate = /^\/api\/projects\/(\d+)\/translate$/.exec(route);
  if (translate) {
    if (method === 'POST') {
      // The completer owns the process-wide translation run while it works.
      if (completionWorkerManager.getState().running) {
        return send(response, 409, { error: 'Proje Tamamlayıcı çalışırken çeviri başlatılamaz; bitmesini bekleyin ya da durdurun.' });
      }
      const body = (await readJson(request)) as {
        chunkSize?: number;
        model?: string;
        agent?: string;
        scope?: TranslateScope;
        ids?: number[];
        engine?: Engine;
      };
      if (body.ids !== undefined) body.ids = readIds(body.ids);
      return send(response, 200, startTranslation(db, Number(translate[1]), body));
    }
    if (method === 'GET') return send(response, 200, translateProgress());
    // Only a run that belongs to this project is stopped by this project's request.
    if (method === 'DELETE') return send(response, 200, stopTranslation(Number(translate[1])));
  }

  const reload = /^\/api\/projects\/(\d+)\/reload$/.exec(route);
  if (reload) {
    const projectId = Number(reload[1]);
    // GET says what a reload would cost, so the panel can name the number in
    // its confirmation rather than warning in the abstract.
    if (method === 'GET') return send(response, 200, { discards: ownWork(db, projectId) });
    if (method === 'POST') return send(response, 200, await reloadProject(db, projectId));
  }

  const bulkState = /^\/api\/projects\/(\d+)\/bulk$/.exec(route);
  if (method === 'POST' && bulkState) {
    const body = (await readJson(request)) as {
      action: 'approve' | 'unapprove' | 'clear' | 'glossary' | 'add_to_glossary';
      ids?: number[];
      filter?: string;
      pos?: string;
      /** Which store a `glossary` fill reads: the owner's Sözlük or the Terim Bankası. */
      from?: 'sozluk' | 'termbank';
    };
    const projectId = Number(bulkState[1]);
    const target = readTarget(body);

    if (body.action === 'glossary') {
      if (body.from !== undefined && body.from !== 'sozluk' && body.from !== 'termbank') {
        throw badRequest("from 'sozluk' ya da 'termbank' olmalı.");
      }
      // A filter is resolved to its ids here, so the fill never reaches past what
      // the owner is looking at (without ids `applyGlossary` takes every untranslated unit).
      // Rows the owner ticked are refilled unless approved (they chose them). A
      // whole-filter fill only touches rows that are still empty, so a waiting or
      // fuzzy tab never has its texts overwritten wholesale.
      const picked = 'ids' in target;
      const ids = picked ? [...target.ids] : unitIdsFor(db, projectId, target.filter);
      let filled = 0;
      let unmatched = 0;
      for (let at = 0; at < ids.length; at += 500) {
        let chunk = ids.slice(at, at + 500);
        if (!picked) {
          chunk = (
            db
              .prepare(
                `SELECT id FROM translation_units
                  WHERE project_id = ? AND state = 'untranslated'
                    AND id IN (${chunk.map(() => '?').join(', ')})`,
              )
              .all(projectId, ...chunk) as { id: number }[]
          ).map((row) => row.id);
          if (chunk.length === 0) continue;
        }
        const result = applyGlossary(db, projectId, {
          ids: chunk,
          state: 'review',
          fallbackAnyTag: true,
          ...(body.from ? { from: body.from } : {}),
        });
        filled += result.filled;
        unmatched += result.unmatched;
      }
      return send(response, 200, { changed: filled, skipped: unmatched });
    }
    if (body.action === 'add_to_glossary') {
      const result = addUnitsToGlossary(db, projectId, target, { pos: body.pos });
      return send(response, 200, {
        changed: result.added,
        skipped: result.skipped,
        empty: result.empty,
        skippedNotApproved: result.skippedNotApproved,
      });
    }
    return send(response, 200, bulkSetState(db, projectId, target, body.action));
  }

  const addToGlossaryRoute = /^\/api\/projects\/(\d+)\/add-to-glossary$/.exec(route);
  if (method === 'POST' && addToGlossaryRoute) {
    const body = (await readJson(request)) as {
      ids?: number[];
      filter?: string;
      pos?: string;
      translation?: string;
      translationPlural?: string;
    };
    const projectId = Number(addToGlossaryRoute[1]);
    const target = readTarget(body);

    return send(
      response,
      200,
      addUnitsToGlossary(db, projectId, target, {
        pos: body.pos,
        translation: body.translation,
        translationPlural: body.translationPlural,
      }),
    );
  }

  const replace = /^\/api\/projects\/(\d+)\/replace$/.exec(route);
  if (method === 'POST' && replace) {
    const body = (await readJson(request)) as {
      find?: string;
      replace?: string;
      ids?: number[];
      filter?: string;
      preview?: boolean;
      caseSensitive?: boolean;
    };
    if (!body.find) return send(response, 400, { error: 'find is required.' });

    // The same scope the bulk actions take: the rows picked, or everything the
    // current filter and search select — not merely the page on screen.
    const target = readTarget(body);

    return send(
      response,
      200,
      replaceInTranslations(
        db,
        Number(replace[1]),
        target,
        body.find,
        body.replace ?? '',
        body.preview === true,
        body.caseSensitive !== false,
      ),
    );
  }

  if (route === '/api/multi-replace/search' && method === 'POST') {
    const body = (await readJson(request)) as unknown as MultiSearchQuery;
    if (body.projectIds !== undefined) body.projectIds = readIds(body.projectIds, 'projectIds');
    if (body.limit !== undefined) body.limit = Math.min(Math.max(0, Number(body.limit) || 0), MAX_PAGE);
    return send(response, 200, searchMultiProjectUnits(db, body));
  }

  if (route === '/api/multi-replace/execute' && method === 'POST') {
    const body = (await readJson(request)) as unknown as MultiReplaceExecuteRequest;
    if (body.unitIds !== undefined) body.unitIds = readIds(body.unitIds, 'unitIds');
    if (body.projectIds !== undefined) body.projectIds = readIds(body.projectIds, 'projectIds');
    try {
      // A ticket, not the answer: the replace runs in batches and reports progress.
      return send(response, 200, startMultiReplace(db, body));
    } catch (err: unknown) {
      return fail(response, err, 400);
    }
  }

  const replaceProgress = /^\/api\/multi-replace\/progress\/([0-9a-f-]{36})$/.exec(route);
  if (replaceProgress && method === 'GET') {
    const progress = getMultiReplaceProgress(replaceProgress[1]!);
    if (!progress) return send(response, 404, { error: 'Bu toplu değiştirme işi yok.' });
    return send(response, 200, progress);
  }

  if (method === 'POST' && route === '/api/units/bulk-approve') {
    const body = (await readJson(request)) as { ids: number[] };
    return send(response, 200, bulkApprove(db, readIds(body.ids)));
  }

  send(response, 404, { error: `No route for ${method} ${route}` });
}

const VIEWS = new Set<QueueView>([
  'all',
  'untranslated',
  'waiting',
  'fuzzy',
  'translated',
  'blocked',
  'upstream',
]);

function readFilter(url: URL): UnitFilter {
  const filter: UnitFilter = {};
  const view = url.searchParams.get('view') as QueueView | null;
  if (view && VIEWS.has(view)) filter.view = view;

  const offset = readCount(url, 'offset');
  if (offset) filter.offset = offset;

  const search = url.searchParams.get('q');
  if (search) filter.search = search;
  if (url.searchParams.get('case') === '1') filter.caseSensitive = true;
  const filterScope = url.searchParams.get('in');
  if (filterScope === 'source' || filterScope === 'translation') filter.scope = filterScope;

  const limit = readCount(url, 'limit', MAX_PAGE);
  if (limit) filter.limit = limit;

  return filter;
}

function readGlossaryQuery(url: URL): GlossaryQuery {
  const query: GlossaryQuery = {};
  const search = url.searchParams.get('q');
  if (search) query.search = search;
  if (url.searchParams.get('case') === '1') query.caseSensitive = true;
  const scope = url.searchParams.get('in');
  if (scope === 'source' || scope === 'translation') query.scope = scope;

  const tagId = Number(url.searchParams.get('tag'));
  if (Number.isFinite(tagId) && tagId > 0) query.tagId = tagId;

  const kind = url.searchParams.get('kind');
  if (kind === 'memory' || kind === 'term') query.kind = kind;
  const pos = url.searchParams.get('pos');
  if (pos) query.pos = pos;
  const origin = url.searchParams.get('origin');
  if (origin === 'trusted' || origin === 'owner') query.origin = origin;
  if (url.searchParams.get('contested') === '1') query.contested = true;
  const sort = url.searchParams.get('sort');
  if (sort) {
    if (sort !== 'tag' && sort !== 'sources') throw badRequest('sort tag ya da sources olmalı.');
    query.sort = sort;
  }
  const dir = url.searchParams.get('dir');
  if (dir) {
    if (dir !== 'asc' && dir !== 'desc') throw badRequest('dir asc ya da desc olmalı.');
    query.descending = dir === 'desc';
  }
  const ignored = url.searchParams.get('ignored');
  if (ignored === '1') query.ignored = true;
  else if (ignored === '0') query.ignored = false;
  const provenance = url.searchParams.get('provenance');
  if (provenance) {
    if (!(PROVENANCES as readonly string[]).includes(provenance)) {
      throw badRequest('provenance wporg, termbank, project ya da manual olmalı.');
    }
    query.provenance = provenance as NonNullable<GlossaryQuery['provenance']>;
  }

  const limit = readCount(url, 'limit', MAX_PAGE);
  if (limit) query.limit = limit;

  const offset = readCount(url, 'offset');
  if (offset) query.offset = offset;

  return query;
}

/**
 * The rows a Terim Bankası / Sözlük bulk action applies to: picked `ids`, or the
 * `filter` (a listing query string, `q=...&in=source&ignored=0`) resolved on the server.
 */
function readGlossaryTarget(body: { ids?: unknown; filter?: unknown }): EntryTarget {
  if (body.ids !== undefined && body.ids !== null) return { ids: readIds(body.ids) };
  if (body.filter !== undefined && body.filter !== null) {
    if (typeof body.filter !== 'string') throw badRequest('filter bir metin olmalı.');
    return { filter: readGlossaryQuery(new URL(`http://x/?${body.filter}`)) };
  }
  return { ids: [] };
}

/** The largest page any listing will hand back, whatever `limit` asks for. */
const MAX_PAGE = 500;

/**
 * A non-negative integer query parameter, absent when not given. Anything else
 * (`abc`, `-1`, `1.5`) is a 400 rather than a quiet default; `max` caps it.
 */
/** The preview scan in flight, so `/api/queue-worker/scan/stop` can end it. */
let queueScan: AbortController | null = null;
const polyglotsScans = new WeakMap<Db, Promise<PolyglotsScanResult>>();

function readCount(url: URL, name: string, max?: number): number | undefined {
  const raw = url.searchParams.get(name);
  if (raw === null || raw === '') return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    throw badRequest(`"${name}" geçerli bir tam sayı olmalı.`);
  }
  return max === undefined ? value : Math.min(value, max);
}

/** The AI memory filters from query parameters (list) or body fields (delete of a whole filter). */
function readMemoryFilter(read: (name: string) => string | undefined): MemoryFilter {
  const scope = read('scope');
  const verdict = read('verdict');
  if (verdict && !(MEMORY_VERDICTS as readonly string[]).includes(verdict)) {
    throw badRequest('"verdict" agreed, flagged veya unknown olmalı.');
  }
  return {
    kind: (read('kind') as Kind) || undefined,
    search: read('search') || undefined,
    scope: scope === 'source' || scope === 'answer' ? scope : 'both',
    caseSensitive: read('caseSensitive') === '1',
    engine: read('engine') || undefined,
    model: read('model') || undefined,
    dateFrom: read('dateFrom') || undefined,
    dateTo: read('dateTo') || undefined,
    verdict: (verdict as MemoryVerdict) || undefined,
  };
}

/** A list of integer ids, or a 400. */
function readIds(value: unknown, field = 'ids'): number[] {
  if (!Array.isArray(value) || !value.every((item) => Number.isInteger(item))) {
    throw badRequest(`${field} bir tam sayı listesi olmalı.`);
  }
  return value as number[];
}

const optionalIds = (value: unknown): number[] | undefined =>
  value === undefined || value === null ? undefined : readIds(value);

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string') throw badRequest(`${field} bir metin olmalı.`);
  return value;
}

/** The rows picked, or everything a filter selects — as the bulk routes take it. */
function readTarget(body: { ids?: unknown; filter?: unknown }): BulkTarget {
  if (body.ids !== undefined && body.ids !== null) return { ids: readIds(body.ids) };
  if (body.filter !== undefined && typeof body.filter !== 'string') {
    throw badRequest('filter bir metin olmalı.');
  }
  return { filter: readFilter(new URL(`http://x/?${body.filter ?? ''}`)) };
}

/** Answer with the error's own status, or `fallback` for one that carries none. */
function fail(response: ServerResponse, error: unknown, fallback: number): void {
  const status = statusOf(error);
  send(response, status === 500 ? fallback : status, {
    error: error instanceof Error ? error.message : String(error),
  });
}

/** What a failed job records, unless the work already recorded it with more detail. */
const jobFailure = (db: Db, kind: 'judge' | 'propose') => (problem: unknown): void => {
  if (isLogged(problem)) return;
  logMessage(db, {
    level: 'error',
    category: kind,
    message: `${kind === 'judge' ? 'Değerlendirme' : 'Öneri'} işi başarısız: ${
      problem instanceof Error ? problem.message : String(problem)
    }`,
  });
};

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf-8');
  if (!text.trim()) return {};

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest('İstek gövdesi geçerli bir JSON değil.');
  }
  // `null` is an empty body, so a handler reading `body.ids` cannot crash on it.
  if (parsed === null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw badRequest('İstek gövdesi bir JSON nesnesi olmalı.');
  }
  return parsed as Record<string, unknown>;
}

async function serveStatic(root: string, route: string, response: ServerResponse): Promise<void> {
  // Any unknown path falls back to index.html so the panel can own its routing.
  const relative = normalize(route === '/' ? 'index.html' : route.slice(1));
  if (relative.startsWith('..')) return send(response, 403, { error: 'Forbidden' });

  try {
    const file = await readFile(join(root, relative));
    response.writeHead(200, { 'content-type': MIME[extname(relative)] ?? 'application/octet-stream' });
    response.end(file);
  } catch {
    try {
      const index = await readFile(join(root, 'index.html'));
      response.writeHead(200, { 'content-type': MIME['.html']! });
      response.end(index);
    } catch {
      send(response, 404, { error: 'Panel is not built. Run `pnpm run build:panel`.' });
    }
  }
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

/** Which CLI a request asked for, as both judging and proposing accept it. */
interface Engines {
  engine?: Engine | undefined;
  model?: string | undefined;
  agent?: string | undefined;
}

/** Dropped rather than passed as undefined, so a provider's own default stands. */
const engines = ({ engine, model, agent }: Engines) => ({
  ...(engine ? { engine } : {}),
  ...(model ? { model } : {}),
  ...(agent ? { agent } : {}),
});

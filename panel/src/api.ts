import { notify, withdraw } from './notify.ts';
export interface CheckFailure {
  rule: string;
  message: string;
}

export interface Candidate {
  translation: string;
  tag: string;
}

export interface Unit {
  id: number;
  msgid: string;
  msgidPlural: string | null;
  msgctxt: string | null;
  msgstr: string | null;
  msgstrPlural: string | null;
  state: 'untranslated' | 'review' | 'ok';
  provenance: 'glossary' | 'ai' | 'human' | null;
  /** Which store filled the unit when `provenance` is `glossary`. */
  filledFrom?: 'sozluk' | 'termbank' | null;
  /** A waiting or fuzzy submission from wp.org the owner has not touched yet. */
  suggestion: 'waiting' | 'fuzzy' | null;
  /** What the service had when the project was imported. */
  upstream: 'current' | 'untranslated' | null;
  /** 1 when the quality checks refuse it. Stored, so the queue can filter. */
  blocked: number;
  failures: CheckFailure[];
  /** Non-blocking observations; never affect blocked, approval, export or bulk approve. */
  warnings: CheckFailure[];
  candidates: Candidate[];
  structured: boolean;
}

export interface Project {
  id: number;
  name: string | null;
  projectPath: string;
  subProject?: string | null;
  translateUrl: string;
  total: number;
  ok: number;
  review: number;
  untranslated: number;
}

export interface TermReading {
  translation: string;
  pos?: string;
  note?: string;
}

export interface TmSuggestion {
  source: string;
  translation: string;
  translationPlural?: string | null;
  similarity: number;
  tag?: string;
}

export interface GlossarySuggestion {
  id: number;
  source: string;
  translation: string;
  translationPlural?: string | null;
  pos?: string | null;
  note?: string | null;
  tag?: string | null;
  isOfficial?: boolean;
}

export interface UnitDetail {
  msgid?: string;
  refs: string | null;
  extractedComments: string | null;
  usageSurface: string | null;
  /** What translate.wordpress.org had at import or reload; null when unknown (older import) or untranslated there. */
  upstreamMsgstr?: string | null;
  upstreamMsgstrPlural?: string | null;
  /** The "Terim Bankası" list: read-only store rows. */
  suggestions?: TmSuggestion[];
  terms?: { source: string; readings: TermReading[] }[];
  /** The "Sözlük" list: owner and official terms. */
  glossaryTerms?: GlossarySuggestion[];
  /** The "AI Hafızası" list: translations the model already gave for this source. */
  aiMemory?: AiMemorySuggestion[];
}

export interface AiMemorySuggestion {
  translation: string;
  translationPlural: string | null;
  model: string | null;
  engine: string | null;
}

/**
 * Every call to the server goes through here, which is why the reporting lives
 * here too. Components were throwing into an unhandled rejection: a write that
 * failed left the screen looking exactly like a write that worked.
 *
 * @param label names the write for the corner message; a read passes none.
 */
/** The group for "the server is not answering", withdrawn as soon as it does. */
const OFFLINE = 'offline';

const json = async <T>(input: string, init?: RequestInit, label?: string): Promise<T> => {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch (problem) {
    // The server is a local process the owner starts by hand, so it goes away and
    // comes back. Tagged, because the message stops being true by itself.
    notify('error', `Sunucuya ulaşılamadı. Çalışıyor mu? (${describe(problem)})`, OFFLINE);
    throw problem;
  }

  withdraw(OFFLINE);

  if (!response.ok) {
    const errorReason = await reason(response);
    notify('error', `${label ?? 'İstek'} başarısız: ${errorReason}`);
    throw new Error(errorReason);
  }

  if (label) notify('ok', label);
  return response.json() as Promise<T>;
};

/** The server sends `{ error }`; fall back to the status when it cannot. */
const reason = async (response: Response): Promise<string> => {
  const body = await response.text().catch(() => '');
  try {
    const parsed = JSON.parse(body) as { error?: unknown };
    if (typeof parsed.error === 'string' && parsed.error) return parsed.error;
  } catch {
    /* not JSON */
  }
  return `${response.status} ${response.statusText}`;
};

const describe = (problem: unknown): string =>
  problem instanceof Error ? problem.message : String(problem);

export const listProjects = () => json<Project[]>('/api/projects');

export interface Export {
  po: Blob;
  /** Entries in the file. */
  exported: number;
  /** Entries left out, because only approved translations are exported. */
  withheld: number;
}

/**
 * Fetch a project's PO and the counts the server reports with it.
 *
 * Not a plain navigation: the counts ride in headers, and a navigation throws them
 * away — which is how a file with nothing in it came to download silently.
 */
export async function exportPo(projectId: number): Promise<Export> {
  const response = await fetch(`/api/projects/${projectId}/export`);
  if (!response.ok) {
    notify('error', `PO indirilemedi: ${await reason(response)}`);
    throw new Error(`${response.status} ${response.statusText}`);
  }

  return {
    po: await response.blob(),
    exported: Number(response.headers.get('x-exported') ?? 0),
    withheld: Number(response.headers.get('x-withheld') ?? 0),
  };
}

export type QueueView =
  | 'all'
  | 'untranslated'
  | 'waiting'
  | 'fuzzy'
  | 'translated'
  | 'blocked'
  | 'upstream';

export interface UnitPage {
  rows: Unit[];
  /** Units matching the filter, not just this page. */
  total: number;
  counts: Record<QueueView, number>;
}

export const listUnits = (projectId: number, params: Record<string, string> = {}) =>
  json<UnitPage>(`/api/projects/${projectId}/units?${new URLSearchParams(params)}`);

/**
 * Apply an action to the ticked rows, or to everything a filter matches. The
 * filter travels as a query string rather than as the ids it stands for.
 */
export type BulkAction = 'approve' | 'unapprove' | 'clear' | 'glossary' | 'add_to_glossary';

/** Which store a `glossary` fill reads: the owner's Sözlük or the Terim Bankası. */
export type FillFrom = 'sozluk' | 'termbank';

export interface AddUnitsToGlossaryResult {
  added: number;
  /** Already in the Sözlük, so left as they were. */
  skipped: number;
  empty: number;
  /** Not approved: only units in state `ok` may be added. */
  skippedNotApproved: number;
  entries: { id: number; sourceText: string; pos: string; added: boolean }[];
}

export const addUnitsToGlossary = (
  projectId: number,
  target: { ids: number[] } | { params: Record<string, string> },
  pos = 'auto',
  override?: { translation?: string; translationPlural?: string },
) =>
  post<AddUnitsToGlossaryResult>(
    `/api/projects/${projectId}/add-to-glossary`,
    {
      ...('ids' in target
        ? { ids: target.ids }
        : { filter: new URLSearchParams(target.params).toString() }),
      pos,
      ...(override ?? {}),
    },
  );

export const bulkSetState = (
  projectId: number,
  action: BulkAction,
  target: { ids: number[] } | { params: Record<string, string> },
  from?: FillFrom,
) =>
  post<{ changed: number; skipped: number }>(
    `/api/projects/${projectId}/bulk`,
    {
      action,
      ...(from ? { from } : {}),
      ...('ids' in target
        ? { ids: target.ids }
        : { filter: new URLSearchParams(target.params).toString() }),
    },
    'Toplu işlem',
  );

export interface ReplaceResult {
  /** Translations in scope containing the text. */
  matched: number;
  /** Of those, how many were written. Zero on a preview. */
  changed: number;
  /** Of those written, how many the quality checks now refuse. */
  blocked: number;
  /** Of those written, how many ended up empty and went back to untranslated. */
  cleared: number;
}

/**
 * Replace text inside translations, across the same scope the bulk actions take.
 *
 * `preview` counts without writing, so the size of a change measured in thousands
 * of rows is known before it is made.
 */
export const replaceInTranslations = (
  projectId: number,
  find: string,
  replace: string,
  target: { ids: number[] } | { params: Record<string, string> },
  preview = false,
  caseSensitive = true,
) =>
  post<ReplaceResult>(
    `/api/projects/${projectId}/replace`,
    {
      find,
      replace,
      preview,
      caseSensitive,
      ...('ids' in target
        ? { ids: target.ids }
        : { filter: new URLSearchParams(target.params).toString() }),
    },
    preview ? undefined : 'Bul ve değiştir',
  );

export const unitDetail = (unitId: number) => json<UnitDetail>(`/api/units/${unitId}/detail`);

/**
 * Record a deliberate exception to one quality check on one string, with the
 * owner's reason.
 */
export const overrideCheck = (unitId: number, rule: string, reason: string) =>
  post<{ ok: true }>(`/api/units/${unitId}/override`, { rule, reason }, 'Kural atlandı');

/** @param approve settle the unit as well; saving alone leaves it waiting. */
export const saveUnit = (
  unitId: number,
  edit: { msgstr?: string; msgstrPlural?: string },
  approve = false,
) =>
  json<{ unit: Unit; blocked?: CheckFailure[] }>(
    `/api/units/${unitId}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...edit, approve }),
    },
    // Unlabelled: a refused save still answers 200, carrying `blocked`, so the
    // outcome is in the body and ReviewTable reports it.
  );

export interface Tag {
  id: number;
  name: string;
  /** All glossary rows carrying the tag (Terim Bankası and Sözlük). */
  entries: number;
  /** Terim Bankası rows. */
  memoryEntries: number;
  /** Sözlük rows. */
  termEntries: number;
  /** Translation projects carrying the tag. */
  projects: number;
  /** Trusted projects carrying the tag. */
  sources: number;
}

export interface TrustedSource {
  id: number;
  translateUrl: string;
  projectPath: string;
  family: string;
  label: string | null;
  rank: number;
  lastSyncedAt: string | null;
  entries: number;
  tagIds: number[];
  translated: number;
  fuzzy: number;
  waiting: number;
  untranslated: number;
  totalStrings: number;
  percent: number;
  existingProjectId?: number | null;
}

export interface SyncProgress {
  running: boolean;
  done: number;
  total: number;
  current: string | null;
  errors: { source: string; message: string }[];
  /** True when only the picked sources ran, so the counts are partial. */
  partial: boolean;
  finishedAt: string | null;
  /** Sources asked for during a run; they run right after it. */
  queued: number[];
  /** What each source's run did; a source that has not changed adds nothing. */
  results: { source: string; seen: number; added: number; linksRemoved: number; entriesRemoved: number }[];
}

export interface GlossaryEntry {
  id: number;
  sourceText: string;
  sourcePlural: string | null;
  msgctxt: string | null;
  pos: string | null;
  note: string | null;
  translation: string;
  translationPlural: string | null;
  origin: 'trusted' | 'owner';
  isOfficial?: number;
  tag: string;
  sources: number;
  /** Contexts this translation has been seen under; not part of its identity. */
  contexts: number;
  /** Translations this string has under this tag, including this one. */
  readings: number;
  /** 1 when the owner switched this Terim Bankası row off; it stays listed but is never used. */
  ignored: number;
  /** Where a Sözlük row came from; null for Terim Bankası rows. */
  provenance: Provenance | null;
}

/** Sözlük rows: wp.org official list, copied from Terim Bankası, added from a project, typed by hand. */
export type Provenance = 'wporg' | 'termbank' | 'project' | 'manual';

export interface EntrySource {
  label: string | null;
  projectPath: string;
  rank: number;
  translation: string;
}

const post = <T>(url: string, body: unknown, label?: string) =>
  json<T>(
    url,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    },
    label,
  );

const del = <T = unknown>(url: string, label?: string) =>
  json<T>(
    url,
    {
      method: 'DELETE',
    },
    label,
  );

export const listTags = () => json<Tag[]>('/api/tags');

export const listSources = () => json<TrustedSource[]>('/api/sources');
export const addSource = (url: string, tagIds: number[], label?: string) =>
  post<{ id: number; queued: boolean; sync: SyncProgress }>('/api/sources', { url, tagIds, label }, 'Kaynak eklendi');
export const reorderSources = (ids: number[]) => post<{ ok: true }>('/api/sources/reorder', { ids }, 'Sıra kaydedildi');
/** No `ids` means every source, plus the official term list. */
export const startSync = (ids?: number[]) =>
  post<SyncProgress>('/api/sources/sync', ids ? { ids } : {}, 'Güncelleme başlatıldı');
export const syncProgress = () => json<SyncProgress>('/api/sources/sync');
/** Aborts the run in flight; `stopped` is false when nothing was running. */
export const stopSyncRun = () =>
  post<{ stopped: boolean; progress: SyncProgress }>('/api/sources/sync/stop', {}, 'Eşitleme durduruluyor');
export const refreshSourcesStats = (ids?: number[], label?: string) =>
  post<{ updated: number }>('/api/sources/stats', ids ? { ids } : {}, label);

export const searchGlossary = (params: Record<string, string>) =>
  json<{ rows: GlossaryEntry[]; total: number }>(`/api/glossary?${new URLSearchParams(params)}`);
export interface EntryDetail {
  sources: EntrySource[];
  /** Where this translation has been seen. Informational only. */
  contexts: string[];
}

export const entryDetail = (id: number) => json<EntryDetail>(`/api/glossary/${id}`);

export interface NewEntry {
  sourceText: string;
  sourcePlural?: string;
  translation: string;
  translationPlural?: string;
  tagId?: number;
  pos?: string;
  note?: string;
}

export const createEntry = (entry: NewEntry) =>
  post<GlossaryEntry>('/api/glossary', entry, 'Sözlük girdisi eklendi');

/** Refused for anything upstream still carries; the server says why. */
export const deleteEntry = (id: number) =>
  json<{ removed: number }>(`/api/glossary/${id}`, { method: 'DELETE' }, 'Sözlük girdisi silindi');

/**
 * Whether this entry is the owner's own to remove. Mirrors `isOwnEntry` on the
 * server, so the button is disabled rather than refused after the click.
 */
export const isOwnEntry = (entry: GlossaryEntry): boolean => {
  if (entry.pos === null) {
    return entry.origin === 'owner' && entry.sources === 0;
  }
  return true;
};

/**
 * The rows a bulk action applies to: picked ids, or everything a filter selects.
 * `filter` is the listing's own query string (`q=...&in=source&ignored=0`); the
 * server resolves it, so rows beyond the loaded page are included.
 */
export type GlossaryTarget = { ids: number[] } | { filter: string };

/** The listing parameters as the query string a bulk action's `filter` takes (no paging). */
export const glossaryFilter = (params: Record<string, string>): string => {
  const { limit: _limit, offset: _offset, ...rest } = params;
  return new URLSearchParams(rest).toString();
};

export const bulkDeleteEntries = (target: GlossaryTarget) =>
  post<{ removed: number }>('/api/glossary/bulk-delete', target, 'Seçilen kayıtlar silindi');

/** Switch Terim Bankası rows off (never deleted) or back on. */
export const setEntriesIgnored = (target: GlossaryTarget, ignored: boolean) =>
  post<{ changed: number }>(
    '/api/glossary/ignore',
    { ...target, ignored },
    ignored ? 'Kayıtlar yok sayıldı' : 'Kayıtlar yeniden etkinleştirildi',
  );

/** Change the part of speech of Sözlük rows. */
export const setEntriesPos = (target: GlossaryTarget, pos: string) =>
  post<{ changed: number; skipped: number }>('/api/glossary/set-pos', { ...target, pos }, 'Kelime türü güncellendi');

export interface CopyMemoryResult {
  added: number;
  skipped: number;
  entries: { id: number; sourceText: string; pos: string; added: boolean }[];
}

/**
 * Copy Terim Bankası rows into Sözlük. `pos` is a fixed part of speech,
 * `auto` (rule-based guess, the default) or `ai` (the chosen tool decides; then
 * `ai` names the tool and model).
 */
export const copyMemoryToTerms = (
  target: GlossaryTarget,
  pos?: string,
  ai?: { engine: string; model?: string; agent?: string },
) =>
  post<CopyMemoryResult>(
    '/api/glossary/copy-from-memory',
    { ...target, ...(pos ? { pos } : {}), ...(pos === 'ai' && ai ? ai : {}) },
  );

export const updateEntry = (
  id: number,
  translation: string,
  translationPlural?: string,
  note?: string,
  pos?: string,
  sourceText?: string,
  sourcePlural?: string,
) =>
  post<{ entry: GlossaryEntry; sourceWordingReturns: boolean }>(
    `/api/glossary/${id}`,
    {
      translation,
      ...(translationPlural !== undefined ? { translationPlural } : {}),
      ...(note !== undefined ? { note } : {}),
      ...(pos !== undefined ? { pos } : {}),
      ...(sourceText !== undefined ? { sourceText } : {}),
      ...(sourcePlural !== undefined ? { sourcePlural } : {}),
    },
    'Sözlük girdisi kaydedildi',
  );

export interface StyleRule {
  tagId: number | null;
  tagName: string | null;
  body: string;
  updatedAt: string | null;
}

export interface MergePreview {
  moving: number;
  colliding: number;
  projects: number;
  sources: number;
  /** `merged` when the merged tags' style texts were appended to the target's. */
  styleGuide: 'none' | 'merged';
}

export interface AddProjectResult {
  projectId: number;
  strings: number;
  /** Units that arrived as a waiting or fuzzy submission, now in review. */
  suggestions?: { waiting: number; fuzzy: number };
  suggestedTags: string[];
}

export const createTag = (name: string) => post<{ id: number }>('/api/tags', { name }, 'Etiket oluşturuldu');
export const renameTag = (id: number, name: string) => post<{ ok: true }>(`/api/tags/${id}`, { name }, 'Etiket adı değiştirildi');
export interface DeleteTagResult {
  ok: true;
  detachedProjects: number;
  movedEntries: number;
  droppedDuplicates: number;
}
export const deleteTag = (id: number) =>
  json<DeleteTagResult>(`/api/tags/${id}`, { method: 'DELETE' }, 'Etiket silindi');
/** The target is an existing tag (`{ to }`) or a new name the merge creates (`{ newName }`). */
export type MergeTargetInput = { to: number } | { newName: string };
export const previewMerge = (from: number[], target: MergeTargetInput, policy?: 'keep-target' | 'take-source') =>
  post<MergePreview>('/api/tags/merge', { from, ...target, policy, preview: true });
export const mergeTags = (from: number[], target: MergeTargetInput, policy: 'keep-target' | 'take-source') =>
  post<MergePreview & { policy: string; targetId: number; merged: number }>(
    '/api/tags/merge',
    { from, ...target, policy },
    'Etiketler birleştirildi',
  );

export const listStyleRules = () => json<StyleRule[]>('/api/style-rules');
export const saveStyleRule = (tagId: number | null, body: string) =>
  post<{ ok: true }>('/api/style-rules', { tagId, body }, 'Üslup rehberi kaydedildi');

export const addProject = (url: string, tagIds: number[]) =>
  post<AddProjectResult>('/api/projects', { url, tagIds }, 'Proje eklendi');
/** What a reload would throw away, for the confirmation. */
export const reloadCost = (id: number) => json<{ discards: number }>(`/api/projects/${id}/reload`);

export const reloadProject = (id: number) =>
  post<{ strings: number; discarded: number }>(
    `/api/projects/${id}/reload`,
    {},
    'Proje yenilendi',
  );

export const removeProject = (id: number) =>
  json<{ ok: true }>(`/api/projects/${id}`, { method: 'DELETE' }, 'Proje silindi');

export const bulkApprove = (ids: number[]) =>
  // Unlabelled for the same reason as saveUnit: `refused` rides on a 200.
  post<{ approved: number; refused: number }>('/api/units/bulk-approve', { ids });

export interface TranslateProgress {
  running: boolean;
  projectId: number | null;
  done: number;
  total: number;
  translated: number;
  flagged: number;
  errors: { chunk: number; message: string }[];
  /** The tail of what opencode wrote, newest last. */
  log: string[];
  /** When the oldest request still out went, epoch ms, or null when none is. */
  waitingSince: number | null;
  /** How many requests are out right now. */
  inFlight: number;
  /** Answers served from what the model already said, rather than bought again. */
  reused: number;
  /** Units the Sözlük / Terim Bankası filled before anything went to the model. */
  filledByGlossary?: number;
  /** Answers thrown away because the owner changed the unit while the model worked. */
  skippedChanged: number;
  timeoutMs: number;
  /** Which CLI and model the run actually chose. */
  engine: Engine;
  model: string | null;
  finishedAt: string | null;
  currentChunk?: { current: number; total: number; sample?: string | undefined } | null;
}

export type TranslateScope = 'untranslated' | 'waiting' | 'selected' | 'all';

/** Which CLI does the translating. */
export type Engine = 'opencode' | 'agy' | 'claude' | 'codex';

export interface AiAgent {
  id: string;
  name: string;
  command: string;
  model: string;
  defaultModel: string;
  enabled: boolean;
  /** Requests out at once through this tool, 1..10. */
  lanes: number;
  icon: string;
  bashSample: string;
  description: string;
  /** The exact command a run spawns, with `<prompt>` / file placeholders. */
  sample: { binary: string; args: string[]; line: string } | null;
}

export const fetchAiSettings = () =>
  json<{ agents: AiAgent[] }>('/api/settings/ai');

/** The enabled tools with their models, in one call. Tool pickers use this. */
export const enabledAgents = async (): Promise<AiAgent[]> =>
  (await fetchAiSettings()).agents.filter((agent) => agent.enabled);

export const saveAiSettings = (agents: AiAgent[]) =>
  post<{ ok: true; agents: AiAgent[] }>('/api/settings/ai', { agents });

export const startTranslation = (
  projectId: number,
  options: {
    agent?: string;
    model?: string;
    scope?: TranslateScope;
    ids?: number[];
    engine?: Engine;
  } = {},
) =>
  post<TranslateProgress>(`/api/projects/${projectId}/translate`, options, 'Çeviri başlatıldı');

export const translateProgress = (projectId: number) =>
  json<TranslateProgress>(`/api/projects/${projectId}/translate`);

export const stopTranslation = (projectId: number) =>
  json<TranslateProgress>(
    `/api/projects/${projectId}/translate`,
    { method: 'DELETE' },
    'Çeviri durduruldu',
  );

export const setSourceTags = (id: number, tagIds: number[]) =>
  post<{ ok: true }>(`/api/sources/${id}/tags`, { tagIds }, 'Etiketler kaydedildi');

export const bulkDeleteSources = (ids: number[]) =>
  post<{ removed: number }>('/api/sources/bulk-delete', { ids }, 'Kaynaklar kaldırıldı');

export const bulkTagSources = (ids: number[], change: { add?: number[]; remove?: number[] }) =>
  post<{ changed: number }>('/api/sources/bulk-tags', { ids, ...change });

export interface ImportSourcesResult {
  added: Array<{ id: number; name: string; strings: number }>;
  skipped: Array<{ id: number; name: string; reason: string }>;
  errors: Array<{ id: number; name: string; error: string }>;
}

export const importSourcesToProjects = (ids: number[]) =>
  post<ImportSourcesResult>('/api/sources/import-to-projects', { ids }, 'Projeler aktarıldı');

export interface SingleProposal {
  id: number;
  translation?: string;
  translationPlural?: string;
  from?: 'glossary' | 'memory' | 'model';
  reason?: string;
}

export async function requestSingleProposal(
  projectPath: string | undefined,
  unit: {
    id: number;
    msgid: string;
    msgidPlural?: string | null;
    msgctxt?: string | null;
    /** The unit's developer comments (`#.`), sent to the model as a note. */
    comments?: string | null;
  },
  engine?: string,
  model?: string,
): Promise<SingleProposal> {
  const { job } = await post<{ job: string }>('/api/propose', {
    projectPath,
    engine,
    ...(model ? { model } : {}),
    items: [
      {
        id: unit.id,
        source: unit.msgid,
        ...(unit.msgidPlural ? { sourcePlural: unit.msgidPlural } : {}),
        ...(unit.msgctxt ? { context: unit.msgctxt } : {}),
        ...(unit.comments ? { comments: unit.comments } : {}),
      },
    ],
  });

  const pollInterval = 1000;
  for (let i = 0; i < 60; i++) {
    await new Promise((resolve) => setTimeout(resolve, pollInterval));
    const state = await json<{ done: boolean; error?: string; result?: { proposals: SingleProposal[] } }>(
      `/api/jobs/${job}`,
    );
    if (!state.done) continue;
    if (state.error) throw new Error(state.error);
    const proposal = state.result?.proposals?.[0];
    if (!proposal) throw new Error('Modelden bir öneri gelmedi.');
    return proposal;
  }
  throw new Error('AI öneri zaman aşımına uğradı.');
}

export interface WporgSettings {
  cookie: string;
}

export interface WporgSessionVerification {
  valid: boolean;
  username?: string | undefined;
  displayName?: string | undefined;
  error?: string | undefined;
}

export interface PublishResult {
  ok: boolean;
  message: string;
  exported: number;
  withheld: number;
}

export const fetchBrandNames = () => json<{ names: string[]; builtIn: string[] }>('/api/settings/brands');

export const saveBrandNames = (names: string[]) =>
  post<{ ok: true; names: string[]; respelled: number }>('/api/settings/brands', { names });

export const fetchWporgSettings = () => json<WporgSettings>('/api/settings/wporg');

export const saveWporgSettings = (cookie: string) =>
  post<{ ok: true }>('/api/settings/wporg', { cookie });

export const verifyWporgSession = (cookie?: string) =>
  post<WporgSessionVerification>('/api/settings/wporg/verify', { cookie });

export const publishToWporg = (
  projectId: number,
  options?: { ids?: number[]; filter?: string; status?: 'current' | 'waiting' },
) =>
  post<PublishResult>(`/api/projects/${projectId}/publish`, options ?? {}, 'wp.org’a yayınlandı');

export interface QueueWorkerConfig {
  family?: 'plugin' | 'theme' | 'patterns' | 'all' | undefined;
  /** Project paths from the preview; only these are walked. Absent: everything in scope. */
  targets?: string[] | undefined;
  mode?: 'dry_run' | 'apply' | undefined;
  autoApprove?: boolean | undefined;
  autoReject?: boolean | undefined;
  /** Replace an unsuitable row with the proposal; excludes `autoReject`. */
  autoUpdate?: boolean | undefined;
  engine?: string | undefined;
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
  /** Rows the scan expects across the run's queues. */
  rowsExpected: number;
  rowsProcessed: number;
  /** Approved by this run (or would be, in a dry run); rows already current are `alreadyApproved`. */
  approved: number;
  rejected: number;
  alreadyApproved: number;
  alreadyRejected: number;
  updated: number;
  skipped: number;
  logs: QueueLog[];
  error?: string | undefined;
  /** Identifies the run in the audit table; empty before the first start. */
  runId: string;
  /** Who is judging. */
  engine: string;
  model: string;
  /** Model requests out right now, of the tool's workers. */
  workers: { busy: number; total: number };
  /** Targets after the current one whose proposals are ready. */
  prepared: number;
}

/** One decided queue row from the durable audit table. */
export interface QueueAction {
  id: number;
  createdAt: string;
  runId: string;
  mode: string;
  projectPath: string;
  slug: string;
  translationId: number;
  source: string;
  translation: string;
  action: string;
  verdict: string | null;
  basis: 'check' | 'glossary' | 'memory' | 'model' | null;
  engine: string | null;
  model: string | null;
  reason: string | null;
  expected: string | null;
  proposal: string | null;
  httpError: string | null;
}

export const getQueueActions = (query: {
  action?: string;
  limit?: number;
  offset?: number;
}) => {
  const params = new URLSearchParams();
  if (query.action) params.set('action', query.action);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.offset !== undefined) params.set('offset', String(query.offset));
  return json<{ total: number; rows: QueueAction[] }>(`/api/queue-worker/actions?${params}`);
};

export interface QueueTargetPreview {
  family: 'plugin' | 'theme' | 'patterns';
  slug: string;
  name: string;
  subProject?: string | undefined;
  projectPath: string;
  queueUrl: string;
  status: 'waiting' | 'fuzzy';
  count: number;
}

export const getQueueWorkerStatus = () =>
  json<QueueWorkerState>('/api/queue-worker/status');

export const startQueueWorker = (config: QueueWorkerConfig) =>
  post<QueueWorkerState>('/api/queue-worker/start', config, 'Kuyruk inceleme başlatıldı');

export const stopQueueWorker = () =>
  post<QueueWorkerState>('/api/queue-worker/stop', {}, 'Kuyruk inceleme durduruldu');

/** One preview row: a project with its waiting and fuzzy counts. */
export interface QueueProjectPreview {
  family: 'plugin' | 'theme' | 'patterns';
  slug: string;
  name: string;
  /** `wp-plugins/slug`: what a start request's `targets` carries. */
  projectPath: string;
  url: string;
  waiting: number;
  fuzzy: number;
}

export const scanQueuePreview = (family?: 'plugin' | 'theme' | 'patterns' | 'all') =>
  post<{
    targets: QueueTargetPreview[];
    projects: QueueProjectPreview[];
    totals: { projects: number; waiting: number; fuzzy: number };
    /** True when the scan was stopped before it finished. */
    cancelled?: boolean;
  }>('/api/queue-worker/scan', { family: family ?? 'all' });

export const stopQueueScan = () => post<{ stopped: boolean }>('/api/queue-worker/scan/stop', {});

// Proje Tamamlayıcı
export interface CompletionLog {
  time: string;
  level: 'info' | 'warn' | 'error' | 'success';
  text: string;
}

export type CompletionScope = 'all' | 'plugin' | 'theme' | 'top-plugin' | 'top-theme';

export interface CompletionScanState {
  /** Changes with every scan; empty before the first one. */
  id: string;
  running: boolean;
  family: CompletionScope;
  pageFamily: 'plugin' | 'theme';
  page: number;
  pages: number;
  checked: number;
  found: number;
  /** Plugin pages to read, when known up front (`top-plugin`). */
  total?: number | undefined;
  error?: string | undefined;
  cancelled: boolean;
  finished: boolean;
}

/** One sub-project between import and cleanup. */
export interface CompletionActive {
  name: string;
  url: string;
  subProject: string;
  step: string;
  unitsDone: number;
  unitsTotal: number;
}

export interface CompletionState {
  scan: CompletionScanState;
  running: boolean;
  phase: 'idle' | 'working' | 'stopping' | 'done' | 'stopped' | 'error';
  projectsTotal: number;
  projectsCompleted: number;
  /** The sub-projects being worked on, in the order they were opened. */
  active: CompletionActive[];
  /** Model request slots in use, and how many there are. */
  workers: { busy: number; total: number };
  /** Projects' worth of work done, open projects counted by their share. */
  projectsProgress: number;
  sent: number;
  leftEmpty: number;
  droppedUpstream: number;
  skippedProjects: number;
  failedProjects: number;
  logs: CompletionLog[];
  error?: string | undefined;
  runId: string;
  engine: string;
  model: string;
}

/** One project of the completion list. */
export interface CompletionProject {
  family: 'plugin' | 'theme';
  slug: string;
  name: string;
  /** `wp-plugins/slug`: what a start request's `targets` carries. */
  projectPath: string;
  url: string;
  percent: number;
  remaining: number;
  waiting: number;
  /** Coverage counting waiting/fuzzy; for plugins, of the `measuredOn` sub-project. */
  effectivePercent: number;
  measuredOn?: 'stable' | 'dev' | undefined;
  selectable: boolean;
  reason?: string | undefined;
}

export interface CompletionConfig {
  /** Project paths from the list, named explicitly (there is no "all" by omission). */
  targets: string[];
  engine?: string | undefined;
  model?: string | undefined;
}

export const getCompletionStatus = () => json<CompletionState>('/api/completion/status');

/** Starts the list scan in the background; progress comes with the status. */
export const scanCompletionProjects = (family: CompletionScope) =>
  post<{ scan: CompletionScanState }>('/api/completion/scan', { family });

/** The list of the latest successful scan. */
export const getCompletionProjects = () =>
  json<{ scanId: string; family: CompletionScope; projects: CompletionProject[] }>('/api/completion/projects');

export const stopCompletionScan = () => post<{ stopped: boolean }>('/api/completion/scan/stop', {});

export const startCompletion = (config: CompletionConfig) =>
  post<CompletionState>('/api/completion/start', config, 'Proje tamamlama başlatıldı');

export const stopCompletion = () => post<CompletionState>('/api/completion/stop', {}, 'Proje tamamlama durduruldu');

export const resumeCompletion = (config: ResumeConfig) => post<CompletionState>('/api/completion/resume', config);
export const resumeQueueWorker = (config: ResumeConfig) => post<QueueWorkerState>('/api/queue-worker/resume', config);

/** Another tool may carry a run on; every other option is the stored one. */
export interface ResumeConfig {
  engine?: string | undefined;
  model?: string | undefined;
}

export type PipelineKind = 'completion' | 'queue';
export type PipelineProjectStatus = 'working' | 'unverified' | 'failed' | 'queued' | 'done' | 'skipped';

export interface PipelineSubProject {
  projectPath: string;
  queueStatus: 'waiting' | 'fuzzy' | null;
  status: string;
  current: number;
  waiting: number;
  fuzzy: number;
  untranslated: number;
}

export interface PipelineProject {
  id: number;
  projectPath: string;
  name: string;
  url: string;
  status: PipelineProjectStatus;
  note: string | null;
  workDone: number;
  workTotal: number;
  percent: number;
  sent: number;
  approved: number;
  rejected: number;
  updated: number;
  left: number;
  subProjects: PipelineSubProject[];
}

export interface PipelineView {
  run: {
    id: string;
    status: 'running' | 'stopped' | 'done' | 'error';
    error: string | null;
    updatedAt: string;
    /** The options the run was started with. */
    config: { engine?: string; model?: string; autoApprove?: boolean; autoReject?: boolean; autoUpdate?: boolean };
    resumable: boolean;
    resumableCount: number;
    counts: Record<PipelineProjectStatus, number>;
  } | null;
  total: number;
  projects: PipelineProject[];
}

export const getPipeline = (kind: PipelineKind, query: { status?: string; limit: number; offset: number }) =>
  json<PipelineView>(
    `/api/pipeline/${kind}?limit=${query.limit}&offset=${query.offset}${query.status ? `&status=${query.status}` : ''}`,
  );

// AI Memory types & client
export interface MemoryEntry {
  id: number;
  kind: 'translation' | 'judgement';
  keyHash: string;
  sourceText: string;
  answer: any;
  model: string | null;
  /** The CLI tool (agy, codex, claude, opencode); null for rows stored before it was recorded. */
  engine: string | null;
  uses: number;
  usedAt: string | null;
  createdAt: string;
}

export interface MemoryCounts {
  translation: number;
  judgement: number;
  reuses: number;
}

export type MemoryVerdict = 'agreed' | 'flagged' | 'unknown';

/** In the engine and model filters: rows whose value is NULL. */
export const MEMORY_NONE = '__none__';

/** Every filter of the AI Hafızası screen; they combine with AND. */
export interface MemoryFilter {
  kind?: 'translation' | 'judgement' | undefined;
  search?: string | undefined;
  scope?: 'source' | 'answer' | 'both' | undefined;
  caseSensitive?: boolean | undefined;
  engine?: string | undefined;
  model?: string | undefined;
  /** Inclusive days, YYYY-MM-DD. */
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  verdict?: MemoryVerdict | undefined;
}

export interface MemoryFacets {
  /** null: rows stored before the tool / model was recorded. */
  engines: Array<string | null>;
  models: Array<string | null>;
}

export interface MemoryResponse {
  total: number;
  entries: MemoryEntry[];
  counts: MemoryCounts;
  facets: MemoryFacets;
}

function memoryQuery(filter: MemoryFilter): Record<string, string> {
  const out: Record<string, string> = {};
  if (filter.kind) out.kind = filter.kind;
  if (filter.search) out.search = filter.search;
  if (filter.scope) out.scope = filter.scope;
  if (filter.caseSensitive) out.caseSensitive = '1';
  if (filter.engine) out.engine = filter.engine;
  if (filter.model) out.model = filter.model;
  if (filter.dateFrom) out.dateFrom = filter.dateFrom;
  if (filter.dateTo) out.dateTo = filter.dateTo;
  if (filter.verdict) out.verdict = filter.verdict;
  return out;
}

export async function fetchMemory(
  params: MemoryFilter & { limit?: number | undefined; offset?: number | undefined } = {},
): Promise<MemoryResponse> {
  const query = new URLSearchParams(memoryQuery(params));
  if (params.limit) query.set('limit', String(params.limit));
  if (params.offset) query.set('offset', String(params.offset));
  return json<MemoryResponse>(`/api/memory?${query.toString()}`);
}

export async function deleteMemoryItem(id: number): Promise<void> {
  await post('/api/memory/delete', { ids: [id] }, 'Hafıza kaydı silindi');
}

export async function deleteMemoryBulk(ids: number[]): Promise<void> {
  await post('/api/memory/delete', { ids }, `${ids.length} hafıza kaydı silindi`);
}

/** Delete everything the filter matches (the whole memory for an empty filter). */
export async function clearAllMemory(filter: MemoryFilter = {}): Promise<void> {
  await post(
    '/api/memory/delete',
    { all: true, ...memoryQuery(filter) },
    Object.keys(memoryQuery(filter)).length > 0 ? 'Filtredeki hafıza kayıtları silindi' : 'Tüm hafıza temizlendi',
  );
}

// System Logs types & client
export interface SystemLog {
  id: number;
  level: 'error' | 'warn' | 'info';
  category: string;
  message: string;
  details: string | null;
  createdAt: string;
}

export interface LogsResponse {
  total: number;
  entries: SystemLog[];
  /** Every category the app writes, for the filter. */
  categories: Array<{ id: string; label: string }>;
}

export async function fetchLogs(params?: {
  level?: 'error' | 'warn' | 'info' | undefined;
  category?: string | undefined;
  search?: string | undefined;
  /** Inclusive day, YYYY-MM-DD. */
  dateFrom?: string | undefined;
  dateTo?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}): Promise<LogsResponse> {
  const query = new URLSearchParams();
  if (params?.level) query.set('level', params.level);
  if (params?.category) query.set('category', params.category);
  if (params?.search) query.set('search', params.search);
  if (params?.dateFrom) query.set('dateFrom', params.dateFrom);
  if (params?.dateTo) query.set('dateTo', params.dateTo);
  if (params?.limit) query.set('limit', String(params.limit));
  if (params?.offset) query.set('offset', String(params.offset));
  return json<LogsResponse>(`/api/logs?${query.toString()}`);
}

export async function clearLogs(): Promise<void> {
  await del('/api/logs', 'Tüm sistem günlükleri temizlendi');
}

// Multi-project Find & Replace
export interface MultiSearchQuery {
  projectIds?: number[];
  sourceText?: string;
  findText: string;
  replaceText?: string;
  caseSensitive?: boolean;
  targetScope?: 'all' | 'singular' | 'plural';
  limit?: number;
  offset?: number;
}

export interface MultiSearchMatch {
  id: number;
  projectId: number;
  projectName: string;
  projectSlug: string;
  msgid: string;
  msgidPlural: string | null;
  msgstr: string;
  msgstrPlural: string | null;
  proposedMsgstr: string;
  proposedMsgstrPlural: string | null;
  state: string;
}

export interface MultiSearchResult {
  total: number;
  projectCount: number;
  matches: MultiSearchMatch[];
}

export interface MultiReplaceExecuteRequest {
  unitIds?: number[];
  projectIds?: number[];
  sourceText?: string;
  findText: string;
  replaceText: string;
  caseSensitive?: boolean;
  targetScope?: 'all' | 'singular' | 'plural';
}

export interface MultiReplaceExecuteResult {
  matched: number;
  changed: number;
  blocked: number;
  /** Of those written, how many ended up empty and went back to untranslated. */
  cleared: number;
  projectCount: number;
  /** Rows not rewritten because they no longer match (changed since the preview). */
  skipped: number;
}

export interface MultiReplaceProjectProgress {
  projectId: number;
  name: string;
  done: number;
  total: number;
}

export interface MultiReplaceProgress {
  state: 'running' | 'done' | 'failed';
  total: number;
  done: number;
  remaining: number;
  currentProject: string | null;
  currentEntry: string | null;
  projects: MultiReplaceProjectProgress[];
  result: MultiReplaceExecuteResult;
  error?: string;
}

export async function searchMultiReplace(params: MultiSearchQuery): Promise<MultiSearchResult> {
  return post<MultiSearchResult>('/api/multi-replace/search', params);
}

/** Starts the replace as a background job; poll `fetchMultiReplaceProgress` with the ticket. */
export async function startMultiReplace(params: MultiReplaceExecuteRequest): Promise<{ job: string }> {
  return post<{ job: string }>('/api/multi-replace/execute', params);
}

export async function fetchMultiReplaceProgress(job: string): Promise<MultiReplaceProgress> {
  return json<MultiReplaceProgress>(`/api/multi-replace/progress/${job}`);
}

/** Collects the finished job's ticket (frees it on the server); throws the job's error, if any. */
export async function collectMultiReplaceJob(job: string): Promise<MultiReplaceExecuteResult> {
  const state = await json<{ done: boolean; error?: string; result?: MultiReplaceExecuteResult }>(
    `/api/jobs/${job}`,
  );
  if (state.error) throw new Error(state.error);
  return state.result as MultiReplaceExecuteResult;
}

export type PolyglotsStatus = 'open' | 'resolved';

export interface PolyglotsRequest {
  id: number;
  wpPostId: number;
  title: string;
  url: string;
  publishedAt: string;
  modifiedAt: string;
  author: string;
  status: PolyglotsStatus;
  contentText: string;
  fetchedAt: string;
}

export interface PolyglotsListResult {
  entries: PolyglotsRequest[];
  lastScanAt: string | null;
  note: string;
}

export interface PolyglotsScanResult extends PolyglotsListResult {
  scanned: {
    newFound: number;
    recheckedOpen: number;
    updated: number;
  };
}

export const fetchPolyglotsRequests = () => json<PolyglotsListResult>('/api/polyglots');
export const scanPolyglotsRequests = () =>
  post<PolyglotsScanResult>('/api/polyglots/scan', {}, 'Polyglots istekleri güncellendi');
export const savePolyglotsNote = (note: string) =>
  post<{ ok: true; note: string }>('/api/polyglots/note', { note }, 'Yanıt metni kaydedildi');

# Working in this repository

This document serves as the architectural and design guide for AI agents and developers modifying this codebase.
Read `README.md` for user-facing features, installation, and general command usage.

## Commit & SemVer Conventions

Use Conventional Commit messages in the existing project style:

* `fix(scope): ...` for user-visible bug fixes and behavior corrections.
* `feat(scope): ...` for backward-compatible functionality additions.
* `test(scope): ...` for test-only changes.
* `docs(scope): ...` for documentation-only changes.
* `refactor(scope): ...` for behavior-preserving restructuring.
* `chore(scope): ...` for maintenance that does not change product behavior.
* `chore(release): bump version to vX.Y.Z [skip ci]` is a separate release commit; do not add it to an ordinary feature or fix unless a version bump is explicitly part of the task.

SemVer follows the commit type: `fix` and `perf` are PATCH, `feat` is MINOR, and a breaking `!` commit or `BREAKING CHANGE:` footer is MAJOR. A release bump must match the highest applicable change and remains a separate `chore(release)` commit.

For a behavior fix, use the `fix` type and a focused scope. Inspect recent history before committing, include the relevant tests in the same commit, and do not mix unrelated worktree changes into it.

---

## 1. Core Architecture & Build Constraints

### Source-Run Constraint
The server and CLI tools execute directly from source using `node --experimental-strip-types` without an intermediate compilation step.
* TypeScript syntax that emits runtime code is prohibited:
  * No constructor parameter properties (`constructor(private readonly x: T)`).
  * No `enum`, `namespace`, or decorators.
  * Internal module imports must retain the `.ts` extension (supported via `allowImportingTsExtensions` in `tsconfig.json`).
* Front-end and Electron builds are the only exceptions:
  * Frontend panel bundles via Vite (`root: 'panel'`, config in `vite.config.ts`).
  * Electron main process bundles via Vite SSR mode (`vite.electron.config.ts`).
  * Test suites run in Vitest under `vitest.config.ts`. Do not merge Vite configs.

### Process & Single-Instance Model
* Single-user, local-only daemon bound strictly to `127.0.0.1`.
* In Electron desktop mode, `app.requestSingleInstanceLock()` guards the process. If another instance exists, the secondary instance immediately invokes `process.exit(0)` after `app.quit()` to avoid contesting port 4173 or the database.
* The HTTP server attempts port 4173 by default and automatically falls back to an ephemeral port (`port: 0`) if port 4173 is occupied.

### translate.wordpress.org Request Gate
* Every request to translate.wordpress.org goes through `wporgFetch` (`src/wporg/limiter.ts`); `test/wporg-limiter.test.ts` fails if another module calls `fetch` for it. api.wordpress.org (`metadata.ts`) and make.wordpress.org (`polyglots.ts`) stay outside.
* One process-wide FIFO gate: request starts are at least 500 ms apart and may overlap, except writes (`write: true`, POSTs), which go one at a time until their response arrives. A write takes its turn before joining the gate, so reads pass the writes that wait.
* Any 429 sets one shared cooldown for all requests (`Retry-After`, capped at `MAX_RETRY_AFTER_MS`; otherwise 60 s) that is only ever extended. The limiter returns the 429 and never retries. Callers' own backoffs overlap with it.
* A request aborted before it went out rejects with `NotSentError`; `onSend` runs synchronously right before the real fetch; `timeoutMs` times the request from that moment, not the wait in the gate.
* The server records one `warn` per 429 in `system_logs` (category `glotpress`: method, path without query, wait; never headers or bodies).

---

## 2. Database & Storage Architecture

### Database Engine & Migrations
* Database operations use `better-sqlite3` synchronously.
* Storage directory resolution (`src/db/path.ts`):
  * **Linux:** `~/.config/wp-translator/wp-translator.sqlite`
  * **Windows:** `%APPDATA%\wp-translator\wp-translator.sqlite`
  * **Development CLI:** Optional project-local directory via `preferLocal: true`.
* Schema changes are strictly forward-only in `src/db/migrations.ts` tracked by `PRAGMA user_version`. `schema.sql` represents version 1 and must never be edited retroactively.
* Migration 21 adds the request-path indexes and the upstream-translation columns:
  * `idx_glossary_list (source_text, tag_id, pos)`: the glossary page walks it in `ORDER BY source_text, tag_id, pos` order inside an id CTE and stops at `LIMIT`; counts are index-only.
  * `idx_glossary_trusted`: partial index on `origin = 'trusted'` for the sweeps in `removeSources` and `src/glossary/sync.ts`.
  * `idx_glossary_fold`: partial expression index on `fold(source_text)` (terminology rows) for the inspector's terminology lookup.
  * `translation_units.upstream_msgstr` / `upstream_msgstr_plural`: what translate.wordpress.org had at import or reload. Written only by `replaceUnits` (import and reload), never by edits; `NULL` for projects imported before the migration until they are reloaded.
* **Expression-index caveat:** `idx_glossary_variant` (migration 19) and `idx_glossary_fold` store the *output* of application-defined functions (`source_variant_hash`, `fold`, registered deterministic in `src/db/open.ts`). If a function's output ever changes, the stored keys silently stop matching; the change then needs a new migration that runs `REINDEX`. `test/index-functions.test.ts` pins `variantText` and `fold` outputs so an accidental change fails a test.
* Migration 23 adds the columns behind the owner's screen specification:
  * `translation_units.suggestion` (`'waiting' | 'fuzzy' | NULL`): an unreviewed translate.wordpress.org submission fetched at import/reload. Cleared whenever the text stops being that submission (owner save/approve/clear, glossary fill, AI translation, find & replace).
  * `glossary_entries.ignored`: a Terim Bankası row the owner switched off. Listed, never used (fills, candidates, prompt terminology, judge evidence).
  * `glossary_entries.provenance` (`wporg | termbank | project | manual`): where a Sözlük row came from. Rows older than the column read as `wporg` when official, `manual` otherwise.
  * `ai_memory.engine` (the CLI tool that answered) and `ai_memory.variant_hash` + `idx_ai_memory_variant` (edge-punctuation/case variant key of a translation question).
* Migration 24 adds `idx_glossary_skeleton`, a partial expression index on `source_skeleton_hash(source_text, source_plural)` (same REINDEX caveat as the other expression indexes; outputs pinned in `test/index-functions.test.ts`).
* Migration 27 adds `ai_agents.lanes` (1..10, default 3, existing rows included): requests out at once per AI tool.
* Inlined asset loading in migrations (`src/db/migrations.ts`) supports both `file://` URIs and `data:application/sql;base64` URLs emitted by Vite bundling.

### Automated Backups
* Implemented in `src/db/backup.ts`.
* On Electron application quit (`before-quit`), an online SQLite snapshot is written to `backups/wp-translator-YYYY-MM-DD_HH-mm-ss.sqlite`.
* Retention policy: Automatically purges older backup files, keeping only the most recent closing snapshots.

### Query Performance & Indexing
* `better-sqlite3` runs synchronously on the main event loop. Statements executed during HTTP requests must never trigger table scans.
* Paged table queries use Common Table Expressions (CTEs) to isolate target row IDs before computing joins or status aggregations.
* Query plans of the glossary page and counts, the trusted sweeps, `listSources`, the terminology lookup and the multi-project replace candidates are pinned with `EXPLAIN QUERY PLAN` in `test/index-plans.test.ts`. The multi-project replace still examines every candidate row (it must verify each replacement), but selected projects are restricted through `idx_unit_upstream (project_id, …)`.
* SQLite's `LIKE` and `NOCASE` fold ASCII only, so searching folds in the application (`src/db/fold.ts`), and the rule follows the column's language (owner decision):
  * `fold` on English **source** columns: all four i-forms collapse to `i`, so `install` finds `Install`.
  * `fold_tr` on Turkish columns (translations, AI answers): `İ` pairs with `i`, `I` pairs with `ı`, so `insan` finds `İnsan` and not `Insan`.
  * The needle is folded with the same function as the column it is compared to. Case-sensitive search is byte-exact (`instr`), never `LIKE`.

---

## 3. Application Screens & Module Responsibilities

The user interface is structured into dedicated screens managed in `panel/src/App.vue`:

### 1. Çeviri İnceleme (`review`) — `panel/src/ReviewTable.vue`
* Interactive workspace for project translation units.
* Filter views: `waiting` (state `review`, not fuzzy), `fuzzy` (`suggestion = 'fuzzy'` and still in `review`), `translated`, `untranslated`, `all`, plus `blocked` and `upstream`.
* Import and reload fetch four exports (`src/server/projects.ts`, `mergeSuggestions` in `src/project/import.ts`): the unfiltered catalogue, `filters[status]=waiting`, `filters[status]=fuzzy` and `filters[status]=untranslated`. The unfiltered export carries a waiting/fuzzy entry with an empty `msgstr`; the filtered ones carry the text. Such a unit lands in `review` (never `ok`) with `suggestion` set; waiting wins over fuzzy. The unfiltered export can also carry a stale/old translation for an original GlotPress counts as untranslated (the untranslated export lists it with an empty `msgstr`); the untranslated export is the truth and clears that unit's `msgstr`/`msgstrPlural` before suggestions are merged, so it lands `untranslated`. A failing filtered fetch fails the whole import and stores nothing.
* Table: status, source, translation, and an actions column ("Sözlüğe ekle", "Temizle"). The inspector shows three separate suggestion lists (Sözlük, Terim Bankası, AI Hafızası) and a single-row "AI ile çevir" with a tool picker when several tools are enabled.
* Bulk actions: approve, un-approve (`ok` → `review`, text untouched), delete translations, fill from Sözlük, fill from Terim Bankası, AI translate, add to Sözlük, publish. A fill on ticked rows refills every non-approved row; a fill on a whole filter only touches rows that are still empty. Everything a fill writes lands in `review`.
* PO download, publish and reload freeze the whole screen behind an overlay until they finish.
* Row detail inspection:
  * Visual markers for invisible/non-rendering whitespace characters (`src/text/whitespace.ts`).
  * The marker legend (`panel/src/Legend.vue`) is shown on this screen and both glossary screens. Clicking a marker in a source text (open row here, detail panel in Sözlük) inserts the real character into the translation field: at the caret of the last focused field, otherwise appended to the singular one (`panel/src/insertAtCaret.ts`). Terim Bankası is read-only and has no insertion.
  * Quality check violation reasons (`src/quality/`).
  * Reason-based quality check override (`overrideCheck` in `src/server/review.ts`).
  * Warning tier: `checkWarnings` / `WARNING_RULES` (`src/quality/check.ts`) produce non-blocking observations (terminal punctuation, ellipsis character, same-as-source, double space, line-break count), returned as `warnings` beside `failures`. They never affect `blocked`, approval, export or bulk approve, and need no override.
  * The translate.wordpress.org translation stored at import (`upstream_msgstr`) is shown when it differs from the current text; nothing is shown for projects imported before it was stored.
* The stored `translation_units.blocked` column is a cache of the blocking checks. `QUALITY_RULES_VERSION` (`src/quality/check.ts`) must be bumped whenever a blocking rule changes; at server start `recomputeBlockedIfRulesChanged` compares it with `app_settings.blocked_rules_version`, recomputes `blocked` only (never state, text or timestamps) once, and stores the marker.
* Keyboard: `J`/`K` navigate, `Enter` approves, `E` edits, `X` selects, `Shift+R` rejects (empties the translation and returns the row to untranslated; a bare `r` is deliberately ignored).
* Add to Sözlük (`addUnitsToGlossary`): only units with `state = 'ok'` are added (provenance `project`); the rest are counted in `skippedNotApproved`. The per-row and inspector buttons are disabled for non-approved rows.
* Find & Replace: the multi-project component (`panel/src/MultiReplace.vue`) mounted with `projectId` pinned to the project on screen; same preview, selection, progress and invariants as screen 11.
* Export: Generates clean, Gettext-compliant PO files containing only approved (`ok`) translations.

### 2. Kuyruk Tarayıcısı (`queue`) — `panel/src/QueueReview.vue` & `src/wporg/queueWorker.ts`
* Autonomous reviewer connecting directly to translate.wordpress.org queues.
* Uses the saved WordPress.org authentication cookie (`app_settings` table). Every URL the cookie is sent to (listing hrefs, pager links, the status POST) must resolve to `https://translate.wordpress.org`; anything else is skipped and logged.
* Scans plugins, themes and patterns (scope: one family or all) for pending (`waiting` / `fuzzy`) submissions (`src/wporg/scanner.ts`).
* Processes queue rows:
  1. Local quality checks. Only **objective** rules (`src/judge/rules.ts`: placeholders, markup, missing plural, edge whitespace, empty) may reject without a model. Every other rule, including any rule added later, is **heuristic**: its failure goes to the model as evidence, never as a decision.
  2. Local glossary exact matching against both stores (`judgeWordings` in `src/judge/verdict.ts`): the Sözlük (any tag) or the Terim Bankası (any tag, `ignored = 0`) holding exactly this wording (and, for a submission with a `msgctxt`, an equal entry recorded under that context) settles it as `exact`. A submission without `msgctxt` is `exact` on an equal entry whatever contexts the entry carries; that is owner-specified. Glossary disagreement is evidence, not a verdict.
  2b. The same variant and skeleton rules as the fills (owner-specified), per store, only when no exact row exists: a submission equal to the re-edged wording (`carryEdges`) of agreeing variant rows, or equal to its own source for an accepted placeholder skeleton, is `exact`. Otherwise the expected wording becomes evidence and a `fallback` for the model; nothing is left in the queue undecided by a variant alone.
  3. AI memory, translation kind (`storedTranslationMatches`, `recallAnyRules`): a translation the model produced earlier for the same source (any project, any rules hash) that equals the submission byte for byte settles it as `agreed` with basis `memory`. Skipped when a heuristic check failed; a different stored answer is not a rejection, and a stored rejection of the same pair wins over the approval.
  4. Queue actions use the local stores as the first authority for a submitted wording: an exact Sözlük, Terim Bankası or AI-memory match is approved without another AI call. A non-matching row is not rejected immediately; the proposal path (AI memory first, then the selected AI tool) translates the source and compares that answer with the submitted wording. If they are equal, the row is approved; if they differ, it is rejectable. With `autoReject` enabled the differing row is rejected, while with `autoUpdate` enabled the proposal is saved through GlotPress instead. The differing glossary wording is never silently substituted.
* A verdict carries a `basis` (`check`, `glossary`, `memory`, `model`). The judge cache key covers the style guide, engine, model, row evidence, applicable terms and a digest of the static judge prompt (`JUDGE_PROMPT_TEMPLATE`); the model is spawned through the executable configured in Settings.
* Proposals (`expected` / `proposal`) are shown to the owner in the audit view; they are never written to a project or a glossary. They reach translate.wordpress.org only through the "update" option below.
* "Uygun bulunmayanları önerilerle güncelle" (`autoUpdate`, owner-specified): a non-matching row is replaced with its AI proposal instead of being rejected; a proposal equal to the submitted wording is already approved and needs no update. `submitTranslation` (`src/wporg/reviewer.ts`) posts it the way the GlotPress editor does: `translation[<original id>][]`, `original_id` and the save button's nonce (`tr.editor` of the row, `button.translation-actions__save`) to `$gp_editor_options.url`. For a validator the new translation becomes current and GlotPress itself retires the waiting/fuzzy submissions of that original, so no reject follows. Success is only the returned row carrying `status-current`; GlotPress answers 200 with plain text for "Identical … already exists" and validation errors. `autoUpdate` and `autoReject` exclude each other (400 when both are true; the panel clears one when the other is ticked). With update on a plural source or a row without a usable proposal is left (`left_rejectable`). Actions: `updated`, `candidate_update` (dry run), `update_error`, `update_failed` (no nonce), `update_indeterminate`; counter `updated`.
* The preview lists one row per project (waiting and fuzzy counts, totals); a run walks everything in scope or only the ticked projects (`targets`, validated project paths). With several AI tools enabled the owner picks the tool for the run.
* The audit view lists the latest run only, filtered by action (owner decision: no history). `queue_actions` holds one run: `queueWorkerManager.start` deletes the earlier runs' rows (silently) before the first row of the new run is recorded.
* The panel has no simulation (owner decision): the scan shows the data, then "Seçilenleri değerlendir (N)" / "Tümünü değerlendir" runs in `apply` mode after a confirmation. The two checkboxes decide whether an approvable / rejectable row is acted on or left in the queue; a row left that way counts as skipped and is audited as `left_approvable` / `left_rejectable`. Every rejection's reason is in the `system_logs` message, in `details.reason` and in `queue_actions`.
* Execution modes on the API: `apply` (executes status changes on translate.wordpress.org) and `dry_run` (no writes; kept for tests, not offered in the panel). `POST /api/queue-worker/start` rejects unknown or mistyped options (`parseQueueWorkerConfig`) instead of coercing them.
* Every decided row is written to `queue_actions` (durable audit table, not subject to the 90-day `system_logs` retention). A failing audit write is logged as an `error` and the run continues. Counters keep `approved`/`rejected` apart from rows that were already current/rejected (`alreadyApproved`/`alreadyRejected`).
* Paging: GlotPress pages at 50 rows and every status change removes a row from the waiting/fuzzy filter, so later rows shift forward. The walk therefore tracks rows by translation id (each row is counted, judged, decided and audited at most once per queue). Rows left in the queue pile up on the first pages, so before judging the pager is followed from the starting page until about 50 unseen rows are gathered (`GATHER_ROWS`, whole pages only) or it ends; nothing is sent while gathering, and each row keeps the URLs of its own page. If something was then sent to translate.wordpress.org (a status POST or a save, whatever its outcome) the walk fetches again from the same starting page, which advances only when a fetch of it brings no unseen row; otherwise (dry run, or every row left) it goes on after the last gathered page. The "sayfada satır bulunamadı" warning applies only to a target's first fetch. Each target has a fetch cap (`MAX_FETCHES_PER_TARGET`); reaching it decides the rows already gathered, logs a warning and moves on to the next target.
* When the model cannot be reached (a `ModelError` from the proposal path) the run stops with one `queue_worker` error naming engine, model and reason; it does not walk the remaining queues and does not switch provider. An aborted request ends the run as stopped.
* Rate limits (`src/wporg/rateLimit.ts`, shared with the completer): a 429 on a list, project page, queue page, status POST or save waits `DEFAULT_COOLDOWN_MS` (90 s, logged in the live log) and repeats that request once; a second one in a row, with no success between, halts the run with one error. The preview scan does the same, so a rate-limited project is never silently left out. Repeating a status POST is idempotent; a repeated save that had been applied answers "Identical … already exists" and is verified in the history. On the final failure the row is audited once (`approve_error` / `reject_error` / `update_error`) and no further row is touched.
* Stop: a write still waiting in the request gate was not sent; the row is audited `left_approvable` / `left_rejectable` with that reason. Only a write that went out can be `*_indeterminate`; that includes one answered 429 and stopped before its retry, and a save refused as a duplicate whose history check could not finish (it has `STOP_GRACE_MS`, 5 s, from the Stop).
* Detects GlotPress markup changes or missing action nonces and surfaces explicit error logs. A publish whose result cannot be read from GlotPress reports that the import may nevertheless have been applied; check translate.wordpress.org before retrying.

### 3. Terim Bankası (`glossary` screen id) — `panel/src/TranslationMemoryBrowser.vue`
* The read-only store built from trusted projects: `glossary_entries` where `pos IS NULL` (the component requests `kind=memory`). Entries arrive through sync and leave when no trusted source holds them any more.
* No edit and no delete on this screen. A row can be ignored / re-enabled per row or in bulk (`glossary_entries.ignored`, `POST /api/glossary/ignore`); an ignored row stays listed and is never used for translation.
* Columns: source, translation, tag, number of trusted sources. The tag and trusted-source headers sort the table (`sort=tag|sources`, `dir=asc|desc` on `GET /api/glossary`; first click, reverse, back to source order). The detail panel lists the trusted projects holding the row by name (`entrySources`). Filters combine: text + scope + tag + case + conflicting ("çelişkili": the same source translated differently) + ignored state.
* "Sözlüğe Ekle" (row, detail panel, bulk) copies rows into the Sözlük with a chosen part of speech, the rule-based guess (`inferPos`, labelled "Otomatik (kural tabanlı)") or "AI karar versin" (`src/glossary/aiPos.ts`): one batched request to the chosen tool, reply validated against the allowed list; any failure writes nothing, logs an `error` (category `glossary`) and never falls back to the heuristic.

### 4. Sözlük (`tm` screen id) — `panel/src/GlossaryBrowser.vue`
* The owner's personal, editable glossary: `glossary_entries` where `pos IS NOT NULL` (the component requests `kind=term`): official wp.org terms (`is_official = 1`), rows copied from the Terim Bankası, rows added from a project, rows typed by hand. `provenance` records which, and is a filter.
* Add form and detail panel edit source, translation, both plurals, part of speech and note; bulk delete and bulk part-of-speech change.
* The owner does not use tags here: rows keep a `tag_id` in the database, the screen shows none, and Sözlük rows match a unit regardless of the project's tags.
* Both glossary screens use the two-step selection in `panel/src/selection.ts`: the header checkbox takes the page, then "Filtredeki N kaydın tümünü seç" hands the filter to the server, which resolves it itself (`entryIdsFor`).

### 5. Güvenilir Projeler (`sources`) — `panel/src/TrustedSources.vue`
* Curated upstream project repository list (`trusted_sources` table).
* Priority ordering determines winning translations when projects disagree.
* Sync engine (`src/glossary/sync.ts`): Fetches upstream PO exports and synchronizes translation memory.
* Adding a source starts a sync of that source right away (queued behind a running sync), so its entries reach the Terim Bankası without a second click.
* "Terim Bankası'nı Eşitle" starts the sync for all sources (plus the official term list) or for the picked sources, polls `/api/sources/sync`, can stop it (`POST /api/sources/sync/stop`, also called by Electron `before-quit`), shows per-source errors and refreshes `lastSyncedAt` afterwards.

### 6. Etiketler & Üslup (`tags`) — `panel/src/TagsAndStyle.vue`
* Manages vocabulary tags (e.g., general WordPress vs. WooCommerce).
* Attaches free-text markdown style guides to tags; injected into AI prompts for contextual guidance.
* Delete: a tag used only by projects is detached from them (its Sözlük rows move to the default tag); a tag attached to a trusted source or carried by a Terim Bankası row is refused with 409 (owner decision: a full tag cannot be deleted).
* Merge: one or more tags into an existing or newly named target, in one transaction. Projects and trusted sources are reassigned, entries move with collision detection, and style guides are concatenated (target first, then each merged tag's text under a heading naming it).
* The global guide (`style_rules.tag_id IS NULL`) is part of every AI request, including the part-of-speech request.

### 7. Proje Ekle (`add`) — `panel/src/AddProject.vue`
* Imports new projects from translate.wordpress.org URLs.
* Retrieves project PO catalogues and scrapes WordPress.org plugin/theme metadata (`src/wporg/metadata.ts`).

### 8. Genel Ayarlar (`settings`) — `panel/src/Settings.vue`
* Configures AI CLI tools (`agy`, `opencode`, `claude`, `codex`), active model identifiers and each tool's "Eşzamanlı worker" count (`src/db/aiSettings.ts`). A count outside 1..10 or not an integer is refused with 400 and nothing is stored.
* Manages WordPress.org session cookies with live connection verification.

### 9. AI Hafızası (`ai_memory`) — `panel/src/AiMemory.vue` & `src/ai/memory.ts`
* Persistent cache of model translations and judgements indexed by content hash and style rules hash; never purged automatically. Each row keeps the tool (`engine`), the model and a use count.
* A translation lookup that misses its exact key tries the edge-punctuation/case variant (`variant_hash`): singular questions only, used only when every row under the key agrees, with the asking unit's own edges restored and the result re-checked.
* This is where the owner reviews model answers. Search with a scope (source / answer / both) and a case toggle; kind tabs (all / translation / judgement) and a kind badge per row; filters by tool and by model (selects fed by the distinct values in the table, `facets` in the list response; NULL is "bilinmiyor", `__none__` on the wire), by day range on `created_at` (inclusive, UTC as stored, same as `src/db/logs.ts`), and by verdict (`Uygun` = `agreed`, `Uygun değil` = `flagged`, `Kararsız` = `unknown`, read from `$.verdict` of the JSON answer; a verdict implies the judgement kind). Rows show creation and last-use time and, for judgements, the verdict and stored reason. All filters combine with AND through one `memoryWhere` (`src/ai/memory.ts`).
* Per-row delete, bulk delete of ticked rows, and "Tümünü Sil": with no filter active it empties the table; with any filter or search active it becomes "Filtredekileri Sil (N)" and deletes exactly the rows the filters list (`POST /api/memory/delete` with `all` plus the same filter fields), not only the visible page.

### 10. Sistem Günlüğü (`logs`) — `panel/src/SystemLogs.vue` & `src/db/logs.ts`
* Central operational log table (`system_logs`) tracking errors, warnings, GlotPress UI drifts, and queue runs.
* Enforces automatic rolling retention, purging records older than 90 days (owner decision).
* The owner's manual actions are not logged. Every AI operation is: one `info` row per unit translated in a run or by a single-row proposal (unit, source, result, engine, model, and whether AI memory or the model answered), raised to `warn` with the rules and messages (`details.failures`) when a run's answer fails a blocking check, plus the `error` rows for failures. Queue decisions live in `queue_actions`.
* Filters: level, category (the list is served from `LOG_CATEGORIES`), text, date range.

### 11. Toplu Bul & Değiştir (`multi_replace`) — `panel/src/MultiReplace.vue` & `src/server/multiReplace.ts`
* Cross-project search and replace engine across all or user-selected projects.
* Search parameters:
  * Optional source filter (`msgid`): guarantees only translation units whose source text matches are modified (e.g. scoping to `"post"` so `"input"` -> `"girdi"` remains untouched).
  * Target translation (`findText`): current incorrect translation to find.
  * Replacement translation (`replaceText`): proposed correct translation.
  * Turkish orthography-aware case-insensitivity on the translation text: `İ` pairs with `i`, `I` with `ı`; every other letter matches both cases.
* Two-stage interactive workflow:
  1. **Search & Preview:** Lists matching translation units across projects with real-time visual highlight of find matches and proposed replacement strings.
  2. **Selective or Global Execution:** Allows granular row-level selection via checkboxes or one-click cross-project replacement.
* Quality & Lifecycle Invariants:
  * Runs as a background job in batches of 200 rows, one transaction per batch, yielding to the event loop between batches so progress polls are served (`GET /api/multi-replace/progress/:job`: total, done, remaining, current project and entry, per-project counts). A failure rolls back its batch, keeps earlier batches, stops the job and logs an `error` (category `multi_replace`). Each row is rewritten from its current text inside the transaction.
  * Target scope: singular, plural or both. With `projectId` the component is pinned to one project (used by the review screen).
  * Runs automated quality checks (`checkTranslation` respecting `qa_exceptions`) on every modified row, marking violations as `blocked`.
  * Resets modified rows to `state = 'review'` and provenance to `'human'`.

### 12. Proje Tamamlayıcı (`complete`) — `panel/src/CompletionReview.vue`, `src/wporg/completionWorker.ts` & `src/wporg/completionScan.ts`
* Brings plugins and themes on translate.wordpress.org (locale `tr`) that are in the chosen scope (the 50% rule below; no threshold for the popular lists) and still have work to 100%: fill the untranslated strings (Sözlük, Terim Bankası, AI memory, model; the existing order, via `startTranslation`), send them to translate.wordpress.org as `current`, delete the temporary local project. UI is modelled on the queue screen: fetch the list, tick projects or take all, start, progress, live "akış" log, link to the active project. Kept mounted across screen changes like the queue screen.
* **Owner-specified exception to "nothing is approved automatically":** this screen approves (`bulkApprove`) and sends without a per-row review. The panel confirms before every start. There is no dry run in the panel.
* List (`scanCompletionCandidates`): `https://translate.wordpress.org/locale/tr/default/wp-plugins/?s=&page=N&filter=percent-completed` (and `wp-themes`), pages 1..10 (`MAX_LIST_PAGES`), a project shown on two pages (the live list shifts) taken once, sorted by `effectivePercent`, then fewest remaining. Cards with no remaining or pending work are not listed (and cost no further request). Scope rule (owner decision): a **plugin** is listed when its `stable` sub-project has (translated + waiting + fuzzy) / (translated + waiting + fuzzy + untranslated) >= 50% (`MIN_PERCENT`), otherwise when `dev` does (`measurePlugin`, compared unrounded); a missing or empty sub-project does not pass, readme sub-projects have no influence, and the card's overall percentage decides nothing. This costs one plugin locale page per card with work, paced by the same pause; a failed one fails the whole scan, and a page with no readable sub-project rows leaves the plugin out with a `warn` in category `completion`. `effectivePercent` is then that sub-project's share and `measuredOn` names it (the plugin's **side**). **One side only** (owner rule): `stable` means `stable` + `stable-readme`, `dev` means `dev` + `dev-readme`; the card's `remaining` becomes the side's untranslated and `waiting` its waiting + fuzzy (`percent` stays the card's), and a qualifying plugin is listed only if that sum is above zero. Lagging table: the list card's remaining counts untranslated, waiting and fuzzy over all four rows, so a card counting more than the table's rows do has a row that lags; if one of the side's rows is then all zeros, `readExports` is set, and the plugin stays listed even when its side shows no work. A backlog the table does show (on the other side, say) never triggers this. A **theme** (single project) is listed when the card's current + waiting/fuzzy coverage is at least 50%. The card's remaining already includes waiting/fuzzy, so they are not added to the total again. The page cap and the threshold are fixed (owner decision; the popular scopes below have neither), and the 10-page cap applies before the scope rule. Scope (`COMPLETION_SCOPES`): `plugin`, `theme`, `all` (both of those two, never the popular lists), `top-plugin`, `top-theme`. List and plugin pages are public: fetched **without** the cookie through `fetchPublicPage` (pause between requests, default 1000 ms, 429 backoff), and every URL goes through `resolveWporgUrl`. The scan runs in the background (`startScan` in `completionWorker.ts`; some 240 plugin pages took about seven minutes live, a few 429 waits included): `POST /api/completion/scan` validates and answers 202, `GET /api/completion/status` carries `scan` (`id`, `running`, `family`, `pageFamily`, `page`/`pages`, `checked`, `found`, `error`, `cancelled`, `finished`), and `GET /api/completion/projects` returns the list. Starting a scan forgets the previous list; only a successful one sets a new one (no partial lists), a failure is shown in the panel and logged as `error` in category `completion`. A second scan and a scan during a run are refused (400), a run during a scan too (409). A scan counts as busy in `/api/app-status` (`completionScanning`) and is stopped on Electron `before-quit`. The panel picks up a running or finished scan on mount and shows a list only for the scope it was fetched for, with nothing ticked (owner decision). The result stays server-side; a start takes its cards from it, never from client-sent names or URLs.
* Popular scopes (`top-plugin` "Popüler 500 eklenti", `top-theme` "Popüler 500 tema"): one public stats page each, `https://translate.wordpress.org/locale/tr/default/stats/plugins/` and `/stats/themes/`, no paging, no cookie (`parseStatsList`; the pages hold fewer than 500 rows). **No 50% threshold** (owner decision): every project with work is listed. **The page's own order is kept** (active installations, descending; owner decision), with no percent sort. Percentages come from the row's counts, never the printed percent (it can exceed 100). A row that cannot be read is left out with a `warn`; a page with no readable row fails the scan (markup drift). A theme row is the whole project and alone decides. A plugin row counts its code sub-project only (stable, or dev without one), not the readmes, so **every** plugin's locale page is read (same pause, abort, unreadable-table and fail-whole-scan rules as above), even when its row shows no work. The side is `stable` when it holds any strings, otherwise `dev`, and the one-side rule applies unchanged. The row cannot show whether the table lags, so an all-zero row on the chosen side always sets `readExports`. The scan state has `pages: 1`, and `total` (plugin pages to read) for `top-plugin`.
* A card with a waiting/fuzzy count is selectable. After import, pending rows are evaluated with the same local Sözlük/Terim Bankası/AI-memory exact matching used by the queue; a non-matching pending row is sent through the selected AI tool for a replacement. Exact local matches are kept byte-for-byte, including brand and URL casing, and are not rewritten by free-text style guides. Pending rows and untranslated rows are snapshotted separately. Immediately before upload, untranslated rows must still be in the untranslated export; pending rows must still be pending with the same original submission, otherwise they are dropped. The card and project exports are still rechecked because either can be stale.
* Sub-projects (`chooseSubProjects`): only the side stored by the scan (`measuredOn`, never re-decided at run time), code then readme, skipping those with neither untranslated nor waiting/fuzzy strings; the other side is never imported, translated or sent. For a `readExports` card (lagging table) the worker reads the untranslated export of each of the side's sub-projects and imports those holding strings, keeping any with waiting/fuzzy ones; a card whose exports confirm nothing is skipped. Themes are the single project `wp-themes/<slug>`. The sub-project table's `sub-project-status percent-N` class is not read (identical on every row).
* Why the pages are scraped: GlotPress's JSON API (`/api/projects/<path>/`) reports the same counts, but only for one sub-project per request, while the plugin's locale page shows all four at once; the list sorted by percent has no API (`/api/locale/…` is a 404), and `/api/languages/tr/…` has no paging and did not answer within 20 s.
* Tags: plugins get the tag named `plugin`, themes `theme` (looked up by name, case-insensitive, never created). A missing tag refuses the start (400) with a Turkish message.
* Per project (`completionWorkerManager`, `src/wporg/completionWorker.ts`): import every chosen sub-project (`addProject`); snapshot untranslated and pending rows separately, evaluate pending rows with local stores/AI memory and use the selected AI tool for non-matches, then approve and send only eligible snapshot units that now hold a translation and are not `blocked` (`bulkApprove`, `publishProjectToWporg` with exactly those ids). Plural strings are translated too. Everything else in the project (upstream translations, owner edits and unrelated suggestions) is never approved or sent. A translation failing a blocking check is stored locally as `blocked`/`review`, never sent, and goes away with the temporary project; once a sub-project reaches the approval step (not when the run halts or stops before it), `logBlocked` writes one `warn` per such string to the akış and `system_logs` with the rule, its message, the source and the refused translation (clipped in the message, whole in `details`). Counts (`sent`, `leftEmpty`) come from what `exportProject` actually exports (complete plural forms included); when nothing is exportable no upload is attempted.
* **Every kind of fill is sent as `current` on this screen** (exact, variant and skeleton Sözlük/Terim Bankası fills, AI memory, model answers), because all of them land in `review` and this screen approves them. This scope is an owner decision. After a failed model request nothing from that sub-project is sent (`SEND_PARTIAL_RESULTS_ON_ERROR`, owner decision): AI memory keeps the answers, so the next run finishes it. The same holds for a failure while pending submissions are being proposed.
* **Upstream re-check:** immediately before the upload the sub-project's `filters[status]=untranslated`, `waiting` and `fuzzy` exports are fetched again (public, no cookie). Untranslated snapshot units must still be in the untranslated export; pending snapshot units must still be pending with the same submitted wording. Changed or disappeared units are dropped, counted (`droppedUpstream`) and logged ("bu arada çevrilmiş, gönderilmedi"). If a fetch fails nothing is sent for the sub-project, the project counts as failed and the run goes on.
* The local project is deleted in a `finally` on every exit path, and only projects this run created: a project already imported locally (checked up front, and on `addProject`'s duplicate error) is skipped and logged, never touched. The ids a run creates are recorded in `app_settings` (`completion_temp_projects`, written synchronously as projects are created and deleted, with each project's address). `sweepTemporaryProjects` deletes what is still there from that record at server start and at the next run start (one `warn` in category `completion`); only recorded ids whose address and fingerprint (`created_at`, `imported_at` and string count, via `projectFingerprint`) still match are ever deleted, so a project the owner deleted or re-imported under a reused rowid is never touched and a stale record is simply dropped. The cleanup waits for or stops a translation run only when it is one of the run's own projects.
* `startTranslation` is a process-wide singleton: the manager refuses to start while `isTranslating()` (409), checks again before every sub-project, and reads running/errors/counters only from the progress object captured right after verifying its `projectId` (the object is replaced for every run that starts). While a completion run is active `POST /api/projects/:id/translate` answers 409. The manager passes `stopOnError`, so no new batch is claimed after the first failed one (requests already out finish and reach AI memory), and reads `progress.errors` afterwards. On an error the whole run stops with one error and nothing from that sub-project is sent (`SEND_PARTIAL_RESULTS_ON_ERROR` in `completionWorker.ts`, the single place the owner can change this); the AI memory keeps the answers, so a re-run is cheap. No provider fallback. Stop: the run stays `running` in phase `stopping` until it has unwound (a request in flight, cleanup), then becomes `stopped`. A stop checked before approval and before the import POST (`signal` on `publishProjectToWporg`) sends nothing; an upload whose POST was already sent cannot be recalled, and its outcome is logged as unverified.
* A publish whose result cannot be read from GlotPress (it may nevertheless have been applied) is logged as an error telling the owner to check translate.wordpress.org; the project counts as failed and the run continues. The engine is chosen like on the queue screen (tool picker with several enabled tools); the optional `provider` argument of `start` is for tests only and is not exposed over HTTP.
* **Request pacing and rate limits:** the worker pauses between its steps (`pauseMs`, default 1000 ms, before every import, the plugin page, the upstream re-check and the publish), and the shared request gate (section 1) spaces every request on top, including the four exports inside `addProject` and the GET→POST pair inside `publishProjectToWporg`. A rate-limit failure (`RateLimited` from the import, the re-check, a pending queue page or its status POST, `RateLimitedBeforePost` from a 429 on the import form's GET) is its own case: the run waits a cooldown (`cooldownMs`, default 90 s, abortable, logged in the akış) and repeats that step once; a second one in a row halts the run with one error ("translate.wordpress.org istek sınırı…") after the usual cleanup. A 429 on the import POST itself or after it is never retried (it may have been applied) and takes the "uygulanmış olabilir" path. A failure before the POST (`!posted`) logs "gönderilmedi" with the plain error and counts the project failed; the "check translate.wordpress.org" wording is only for a POST that went out.
* `execute` cannot leave `running = true`: a wrapper ends every run with `running = false` and a final phase even when logging or a DB write throws, and nothing reaches Node as an unhandled rejection.
* Public pages are fetched by `fetchPublicPage` (`redirect: 'manual'`, a redirect is followed only to translate.wordpress.org, bounded hops; `Retry-After` capped at 120 s; a request without an answer fails after 60 s, `REQUEST_TIMEOUT_MS`). `fetchExport` is unchanged for its other callers.
* API: `POST /api/completion/scan` (`{family: 'plugin'|'theme'|'all'|'top-plugin'|'top-theme'}`, optional `pauseMs`/`backoffMs`; 202), `GET /api/completion/projects`, `POST /api/completion/scan/stop`, `POST /api/completion/start` (strict `parseCompletionConfig`; accepted keys `targets` (required, non-empty, explicit; the panel sends exactly the ticked projects, or all selectable ones for "Tümünü tamamla"), `engine` (must be an enabled agent), `model`, `pauseMs`, `backoffMs`, `cooldownMs`; any other key is a 400), `POST /api/completion/stop`, `GET /api/completion/status`. Logs go to `system_logs` category `completion`; `/api/app-status` reports `completionRunning` and counts it in `busy`; Electron `before-quit` stops it.

---

## 4. AI Engine & CLI Integration Rules

* Supported CLI engines reside in `src/translate/` (`agy.ts`, `opencode.ts`, `claude.ts`, `codex.ts`).
* **No Automatic Provider Fallback:** When a model fails, times out, or exhausts quota, the operation must fail explicitly and record the error in `system_logs`. Automatic switching between providers is prohibited to prevent unexpected API costs.
* **Failures are recorded:** a failed translate chunk, propose request, judge request and sync source writes an `error` row to `system_logs` (categories `translate`, `propose`, `judge`/`queue_worker`, `sync`) in addition to being returned to the caller.
* **Lanes and batches:** translate runs and proposals keep `ai_agents.lanes` requests out at once (set per tool in Genel Ayarlar; an explicit `lanes` option overrides it), lanes starting `STAGGER_MS` (1 s) apart. A request holds at most `DEFAULT_CHUNK` (25) strings or `DEFAULT_CHUNK_CHARS` (2,000) characters of source. Each batch gets `ATTEMPTS` tries. A proposal batch that fails them all writes its `error` row, stops further batches, waits for those out and throws `ModelError` (`src/server/errors.ts`). A translate run goes on after a failed batch unless `stopOnError` is set.
* **Tool choice:** wherever AI is used (bulk translate, single-row translate, queue review, project completion, part-of-speech) the panel shows a tool picker when more than one tool is enabled (`enabledAgents()` in `panel/src/api.ts`), uses the single enabled tool silently, and disables the action with a hint when none is.
* **Sample command:** each adapter exports its argument builder (`agyArgs`, `codexArgs`, `claudeArgs`, `opencodeArgs`); the real spawn and `sampleCommand` (`src/translate/sample.ts`) both use it, so the command shown in Settings is the command that runs.
* **Configured executable:** the command saved for an engine in Settings (`ai_agents.command`, resolved by `binaryFor`) is the executable spawned by translate, propose and judge alike.
* **Known limitation (Windows):** the adapters pass `shell: true` on `win32`, so the prompt argument goes through `cmd.exe`. This has not been verified against quoting edge cases on Windows.
* **Stdin Handling:** CLI spawn invocations must ignore stdin (`stdio: ['ignore', …]`) to prevent commands like `opencode` from hanging indefinitely.
* **Tool Call Refusal:** Prompts must enforce `NO_TOOLS` to prevent models from attempting shell or filesystem commands during batch translation turns.
* **Escaped Quote Repair:** Language models occasionally echo JSON string escaping (`\"`). `src/text/escapes.ts` sanitizes these responses before quality checks run.

---

## 5. Desktop & Native Packaging

* Electron packaging uses Electron 42 (ABI 146) to match precompiled `better-sqlite3` native binaries.
* `scripts/fetch-native.ts` downloads prebuilt native binaries for Linux and Windows, eliminating the need for local C++ build tools.
* Desktop system tray (`electron/main.ts`) monitors `/api/app-status` and animates the tray icon when background tasks or queue workers are running.
* GitHub Actions (`.github/workflows/release.yml`) builds AppImage and Portable ZIP packages upon pushes or merges to the `main` branch.

---

## 6. Testing Strategy & Conventions

Tests reside in the `test/` directory and are run via Vitest:

* `test/setup-limiter.ts` sets the request gate's spacing and default cooldown to 0 before every test; the limiter's own tests set theirs.
* **Property & Regression Guards:** Tests must assert invariants and architectural properties rather than merely executing functions.
* **Edge Case Parsers:** Naive parser edge cases (empty strings, `msgid "0"`, escaped quotes, significant trailing whitespace, plural forms) are tested against `test/fixtures/edge-cases.po`. Add to this fixture rather than creating new ones.
* **Query Plan & Performance Tests:** Verify query execution plans using SQLite `EXPLAIN QUERY PLAN` to ensure statements hit required indexes without table scans.
* **Component Shape Tests:** Assert component structure and attributes to protect against subtle UI drift.
* **Screen specification tests:** `test/spec-*.test.ts` walk every user-facing action of a screen through HTTP against a real server on `:memory:` (stub provider, stubbed `fetch`; no AI CLI and no wordpress.org). A new button or route gets its happy path there.
* **Browser smoke test:** `pnpm run smoke` (`test/e2e/`) builds the panel, starts the server on a throwaway database and drives every screen in headless Chrome: tabs, search, editor buttons, bulk actions, glossary screens, replace with progress, deletes. Controls that leave the machine (scan, sync, verify, publish, AI) are checked for presence only. It fails on any console error, HTTP error or request outside `127.0.0.1`. Not part of `pnpm test` or CI (needs Chrome).
* **Type checks:** `pnpm run typecheck` checks the server and CLI (`tsconfig.json` includes no `.vue` file); `pnpm run typecheck:panel` checks the panel and Vue templates (`tsconfig.panel.json`) and must stay at 0 errors. CI runs both.

---

## 7. Deliberate Design Choices & Accepted Trade-offs

* **Synchronous SQLite:** Kept synchronous to guarantee transactional integrity and eliminate complex async locking. Long-running tasks must be broken into batches or run outside the SQLite thread.
* **Fill order (owner-specified):** Sözlük, then Terim Bankası, then AI memory, then the model. `applyGlossary` (`src/glossary/match.ts`) runs on the bulk fill actions (`from: 'sozluk' | 'termbank'`) and at the start of every AI translation run, so only what the stores cannot fill reaches AI memory and the model. AI memory is then applied to the whole pool before batching (translate runs and proposals; each string looked up and stored with its own terms, so the rules hash does not depend on batch or slice size), so only unanswered strings take batch slots; a question repeated within a run is asked once and the repeats are settled from memory afterwards. It does **not** run at import or reload (owner decision): a project arrives exactly as translate.wordpress.org has it, and the owner chooses what to do.
  * States (owner-specified): nothing in a project is approved automatically. Every fill (Sözlük, Terim Bankası, exact or variant) and every AI memory or model answer lands in `review`; the owner approves. (`applyGlossary` still defaults to `ok` for an exact match; both callers pass `state: 'review'`. A fill that fails a blocking check is `review` whatever was asked.)
  * Neither store is tag-scoped (owner-specified): Sözlük rows match in every project, and Terim Bankası rows under a tag the project does not carry still fill (`fallbackAnyTag`). Tags exist to choose the style guide and context sent to the model, not to withhold a known translation. The same holds for queue judging (`judgeWordings`).
  * AI memory is reused as is (owner-specified): an exact rules-key hit first; otherwise every answer stored for the same question under any rules (`recallAnyRules`: another project, style guide, tool or model) is reused when all of them agree. Disagreeing rows are ignored and the model is asked. This applies to translations (`splitByMemory`) and to judgements (`src/judge/ask.ts`).
  * Several Sözlük rows with different translations (noun and verb, say) → the first (owner rows before official, then lowest id) is written.
  * Sözlük variant, then Terim Bankası exact, then Terim Bankası variant follow, each only when the step before found nothing.
* **Exact String Matching, with a guarded variant fallback:** Glossary matching tries the exact source bytes first (`source_hash`). Only when that finds nothing does it try an edge-punctuation/case variant (`source_variant_hash`, `variantText`), and a variant fills a unit only when every matching entry agrees on the wording. A variant fill always lands in `review` (never `ok`) with the unit's own edge punctuation restored, because it is a guess about identity. The translation also follows the unit's case (`carryVariant` in `src/glossary/key.ts`, used by the fill, queue judging, the inspector lists and AI memory): an ALL CAPS unit upper-cases it (Turkish rules, placeholders and tags untouched), otherwise only the first letter is raised or lowered, never title-cased, and a name, acronym or brand in first position is not lowered; a unit whose source equals the entry's keeps the entry's casing. Normalization is not applied beyond that, because real-world catalogues show that aggressively normalized matches often map to incorrect translations.
* **Skeleton match for placeholder-only strings (owner-specified):** the last step inside each store, after exact and variant. A singular source made only of printf placeholders and safe separators (`skeletonOf` in `src/glossary/key.ts`: whitespace, dashes, `/ | : , . ( ) [ ]`, quotes, `· • → @` and a few dash/quote/arrow entities) is filled with its own text when the store holds at least one identity-translated row with the same placeholder sequence and no row with that sequence reorders the placeholders. `%%`, a bare `%`, `#`, `$`, `&`, digits and `×` disqualify the string, because real entries show those are translated (`%s%%` → `%%%s`, `$12` → `12$`, `%1$s #%2$s` → `%1$s %2$s numaralı`). So `%s / %d` fills from a stored `%s - %d`, always in `review`.
* **Terminology candidates use inflection folding, fills never do:** choosing which terminology rows go into a prompt (`candidateKeys`, `baseForms` in `src/glossary/terminology.ts`) folds conservative English inflections so `archives` can bring up `archive`. That selection only decides what the model is *shown*; it never fills a translation and never affects glossary matching.
* **Local-Only Security Boundary:** The application binds strictly to `127.0.0.1` and does not implement authentication. It assumes the local machine is secure.
* **GlotPress DOM Scraping:** WordPress.org does not provide a public write API for translations; queue reviewing relies on authenticated HTTP requests and DOM parsing. GlotPress UI template discrepancies are caught and recorded in `system_logs`.
* **One-Way Glossary Writes:** Edits made in a project or outputs generated by AI never write to `glossary_entries`. Only human-approved upstream imports and direct owner actions (the glossary screens, "Sözlüğe ekle" on an approved unit) populate it. The one AI-assisted write is the part of speech of a row the owner chose to copy: the model picks a label from a fixed list, never a source or a translation.

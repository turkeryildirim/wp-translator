# WP Translator

An autonomous AI translation and review assistant designed for WordPress plugins, themes, and core localization into Turkish.

It keeps translations accurate and consistent by grounding language models in human-approved upstream translations from [translate.wordpress.org](https://translate.wordpress.org) and in your own glossary.

WP Translator runs entirely locally on your computer with a local SQLite database, offering both a standalone desktop application and a web interface.

---

## Key Features

* **Two Local Stores, One Fill Order:** *Terim Bankası* is the read-only store synced from curated trusted WordPress projects (entries can be switched off with "yok say" but not edited). *Sözlük* is your personal, editable glossary with parts of speech: its first terms came from the official WordPress Turkish glossary, which it is no longer synced with; the rest are entries copied from Terim Bankası, entries added from your projects and entries typed by hand. Every automatic translation tries Sözlük, then Terim Bankası, then AI memory, and only then the model. Case or punctuation variants (`search` → `Search...`, `(search)`, `search:`) are matched too. Nothing is approved automatically in a project: every fill and every AI answer waits for your review. Neither store is limited by tags, and AI memory is shared across projects.
* **Waiting & Fuzzy Suggestions:** Importing a project also fetches its unreviewed translate.wordpress.org submissions; they arrive in review (never approved) under the Waiting and Fuzzy tabs. Nothing is translated automatically at import: you see the project as it is upstream and decide what to fill.
* **Pick the AI Tool:** With several CLI tools enabled, every AI action (bulk or single-row translation, queue review, project completion, part-of-speech detection) lets you choose the tool. Settings shows the exact command each tool is run with.
* **Tag-Based Terminology & Style Guides:** Supports domain-specific vocabularies (e.g., standard WordPress vs. WooCommerce e-commerce terminology) paired with customizable style rules passed directly to the model.
* **Autonomous Queue Reviewer:** Directly connects to WordPress.org translation queues using your session cookie. Automatically scans pending suggestions across projects, applies local quality checks, approves only what your Sözlük, the Terim Bankası or AI memory already hold exactly, and rejects non-matching submissions when rejection is enabled. Instead of rejecting, it can ask the selected AI tool (after AI-memory lookup) for a proposal and save that proposal. Every rejection reason is logged. Each run's progress is kept ("İşlemdeki Projeler"), so an interrupted run can be resumed with a button, also with another AI tool.
* **Multi-Project Find & Replace:** Dedicated cross-project search and replace screen. Supports optional source text (`msgid`) scoping, accurate Turkish case sensitivity (Ç/ç, İ/i, I/ı), live visual preview with match highlighting, and two-stage bulk execution (selected rows or all matching projects). Replaced rows are automatically re-evaluated by quality checks and moved to review.
* **Project Completer (Proje Tamamlayıcı):** Takes themes on translate.wordpress.org whose translated + waiting/fuzzy coverage is at least 50%, and plugins whose stable sub-project (or, failing that, dev) reaches the same share; readme sub-projects and the plugin's overall percentage play no part in that choice. Only the side that qualified is completed, code and readme (stable and stable-readme, or dev and dev-readme), and a plugin whose side has nothing left to do is not listed (Turkish, highest share first, from the first 10 list pages per family). Fetching the list runs in the background and takes several minutes, with its progress on screen; nothing in the list is ticked for you. It evaluates waiting/fuzzy submissions with the local Sözlük, Terim Bankası and AI memory, asks the model for non-matching pending text, translates remaining strings (Sözlük, Terim Bankası, AI memory, then the model; a string with several different Sözlük translations is left to AI memory and the model), sends the translations that pass the quality checks to translate.wordpress.org as current, and deletes the temporary local project. Projects with no remaining or pending work are excluded. Two further scopes take the most installed plugins and themes ("top 500", from the locale's stats pages): they have no 50% threshold and keep the order of those pages (active installations). Exact local matches keep their stored casing, which avoids rewriting brands and URLs through free-text style rules. This is the one screen that approves and sends without asking per row, so it asks for confirmation before every run. Each project's progress is kept ("İşlemdeki Projeler"): an interrupted run can be resumed with a button, and an upload whose outcome is unknown is shown as "Doğrulanamadı" and never sent again.
* **Translation Review & PO Export:** Interactive paged queue with visual markers for invisible whitespace characters, inline quality check inspection with reason-based override, non-blocking style warnings, the original translate.wordpress.org translation next to your edit, precise find-and-replace, and standard Gettext PO export.
* **AI Memory & Cache Management:** Caches model translation outputs and judgements permanently, with the tool, model and use count of each answer. A dedicated screen offers Turkish-aware search (source, answer or both; case-sensitive or not), separate tabs for translations and judgements, and single, bulk or complete deletion.
* **Operational Logs & Diagnostics:** Built-in 90-day rolling system log that tracks every AI operation (each translated string with tool and model), GlotPress template changes, queue progress, and engine errors. Your own manual edits are not logged.
* **Automatic Database Backups:** Automatically creates an online SQLite snapshot upon closing the desktop app, keeping the last 7 closing backups in your configuration folder.

---

## Desktop Application

Prebuilt portable releases are generated automatically for Linux and Windows:

* **Linux:** Portable AppImage (stores database in `~/.config/wp-translator/`)
* **Windows:** Portable ZIP with executable (stores database in `%APPDATA%\wp-translator\`)

Both packages run standalone without requiring system-level installation.

---

## Development & Source Execution

### Prerequisites

* **Node.js** >= 22 (runs directly from source using native type stripping)
* **pnpm** >= 9

### Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Build the Vue panel
pnpm run build:panel

# 3. Start the local server
pnpm run serve
```

The web panel is served locally at `http://127.0.0.1:4173`.

To launch the desktop interface during development:
```bash
pnpm run build:electron
pnpm start
```

---

## CLI & NPM Commands

| Command | Purpose |
|---|---|
| `pnpm test` | Runs the full Vitest unit and integration test suite |
| `pnpm run test:watch` | Runs tests in interactive watch mode |
| `pnpm run typecheck` | Validates TypeScript contracts across server and CLI (`tsc --noEmit`) |
| `pnpm run typecheck:panel` | Validates types across Vue components and templates (`vue-tsc --noEmit -p tsconfig.panel.json`) |
| `pnpm run dev:panel` | Starts the Vite development server with hot-module replacement for UI development |
| `pnpm run build:panel` | Compiles the production Vue panel into `dist/panel` |
| `pnpm run build:electron` | Compiles the Electron main process into `dist/electron` |
| `pnpm run build:all` | Builds both the panel and the Electron main process |
| `pnpm start` | Launches the Electron desktop application |
| `pnpm run serve` | Runs the HTTP backend directly from source (`src/cli/serve.ts`) |
| `pnpm run style-guide:sync` | Synchronizes the seeded style guide Markdown file into the database |
| `pnpm run dist:linux` | Fetches Linux native bindings and packages the Linux AppImage |
| `pnpm run dist:win` | Fetches Windows native bindings and packages the Windows Portable ZIP |

---

## AI CLI Configuration

WP Translator integrates with command-line AI tools installed on your system:

* **agy** (Gemini models via Google Antigravity CLI)
* **opencode** (OpenCode interpreter)
* **claude** (Anthropic Claude CLI)
* **codex** (Custom or automated scripts)

Models, executable paths, and arguments can be configured in the **Genel Ayarlar (Settings)** tab in the application.

---

## Configuration & Environment Variables

| Variable | Description | Default |
|---|---|---|
| `WPT_PORT` | Port for the local HTTP server | `4173` (falls back to an ephemeral port if occupied) |
| `WPT_DB` | Path to the SQLite database file | OS config directory in desktop app, or local `wp-translator.sqlite` in CLI |
| `WPT_PANEL` | Path to the compiled frontend panel directory | `dist/panel` |

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export interface Migration {
  version: number;
  sql: string;
}

function readAsset(url: URL): string {
  if (url.protocol === 'data:') {
    const comma = url.pathname.indexOf(',');
    const isBase64 = url.pathname.slice(0, comma).includes(';base64');
    const data = url.pathname.slice(comma + 1);
    return Buffer.from(data, isBase64 ? 'base64' : 'utf-8').toString('utf-8');
  }
  return readFileSync(fileURLToPath(url), 'utf-8');
}

const initialSchema = (): string =>
  readAsset(new URL('./schema.sql', import.meta.url));

/**
 * The seeded Turkish style guide, read from `style-guide/tr-genel.md` so that
 * file stays the single copy. Seeded once, on first open, so later edits in the
 * panel are never overwritten.
 */
const styleGuide = (): string => {
  try {
    return readAsset(new URL('../../style-guide/tr-genel.md', import.meta.url));
  } catch {
    return '';
  }
};

/** The data half of migrations 31 and 32; running it again changes nothing. */
const termsSql = (translationFn: 'term_translation' | 'bare_translation', only = ''): string => `
      UPDATE glossary_entries
         SET translation = ${translationFn}(source_text, translation),
             translation_plural = CASE WHEN source_plural IS NULL THEN NULL
                                       ELSE ${translationFn}(source_plural, translation_plural) END,
             source_plural = CASE WHEN translation_plural IS NULL THEN NULL ELSE term_source(source_plural) END,
             source_text = term_source(source_text),
             source_hash = source_hash_of(term_source(source_text),
                             CASE WHEN translation_plural IS NULL THEN NULL ELSE term_source(source_plural) END)
       WHERE pos IS NOT NULL ${only};

      CREATE TEMP TABLE term_dup (id INTEGER PRIMARY KEY, keep_id INTEGER NOT NULL);
      INSERT INTO term_dup (id, keep_id)
        SELECT id, keep_id FROM (
          SELECT id, first_value(id) OVER (
                       PARTITION BY source_text, fold(translation)
                       ORDER BY source_plural IS NULL, translation, id) AS keep_id
            FROM glossary_entries WHERE pos IS NOT NULL)
         WHERE id <> keep_id;
      CREATE INDEX temp.idx_term_dup_keep ON term_dup (keep_id);

      UPDATE glossary_entries
         SET note = (SELECT group_concat(note, char(10)) FROM (
               SELECT g.note FROM glossary_entries g
                WHERE g.note <> '' AND (g.id = glossary_entries.id
                   OR g.id IN (SELECT id FROM term_dup WHERE keep_id = glossary_entries.id))
                GROUP BY g.note ORDER BY min(g.id)))
       WHERE id IN (SELECT keep_id FROM term_dup);

      UPDATE glossary_entries
         SET tag_id = (SELECT id FROM tags ORDER BY name = 'wordpress' DESC, id LIMIT 1)
       WHERE id IN (SELECT d.keep_id FROM term_dup d
                      JOIN glossary_entries g ON g.id = d.id JOIN glossary_entries k ON k.id = d.keep_id
                     WHERE g.tag_id <> k.tag_id);

      INSERT OR IGNORE INTO glossary_entry_contexts (entry_id, msgctxt)
      SELECT d.keep_id, c.msgctxt
        FROM term_dup d CROSS JOIN glossary_entry_contexts c ON c.entry_id = d.id;
      UPDATE translation_units
         SET glossary_entry_id = (SELECT keep_id FROM term_dup WHERE id = glossary_entry_id)
       WHERE glossary_entry_id IN (SELECT id FROM term_dup);
      DELETE FROM glossary_entries WHERE id IN (SELECT id FROM term_dup);
      DROP TABLE temp.term_dup;
`;
export const LOWER_TERMS_SQL = termsSql('term_translation');

/**
 * Forward-only, applied in order, each in a transaction with `PRAGMA
 * user_version` moved to match. `schema.sql` is version 1 and is never edited
 * again, so every database ends up identical rather than merely similar.
 */
export const migrations: readonly Migration[] = [
  { version: 1, get sql() { return initialSchema(); } },
  {
    version: 2,
    // The official glossary distinguishes terms by part of speech — `archive`
    // is `arşiv` as a noun and `arşivle` as a verb. It cannot live in `msgctxt`,
    // which is written verbatim into exported PO files.
    sql: `
      ALTER TABLE glossary_entries ADD COLUMN pos TEXT;
      ALTER TABLE glossary_entries ADD COLUMN note TEXT;

      -- Two invariants, not one, because the table now holds two kinds of row.
      --
      -- Translation memory (pos IS NULL): one translation per source, context
      -- and tag, so a second cannot be added silently.
      --
      -- Terminology (pos IS NOT NULL): the official glossary deliberately offers
      -- alternatives under one part of speech — 'author' is both 'yazar' and
      -- 'geliştirici' as a noun — so the translation belongs in the key. Folding
      -- them together would make the import overwrite itself on every run.
      DROP INDEX idx_glossary_key;

      CREATE UNIQUE INDEX idx_glossary_memory_key
        ON glossary_entries (source_hash, ifnull(msgctxt, ''), tag_id)
        WHERE pos IS NULL;

      CREATE UNIQUE INDEX idx_glossary_term_key
        ON glossary_entries (source_hash, pos, translation, tag_id)
        WHERE pos IS NOT NULL;

      CREATE INDEX idx_glossary_term_lookup
        ON glossary_entries (tag_id, source_text);
    `,
  },
  {
    version: 3,
    // The export carries the catalogue's own headers back out: Plural-Forms
    // decides how many msgstr slots an entry has, and Language names the locale.
    sql: `ALTER TABLE projects ADD COLUMN po_headers TEXT;`,
  },
  {
    version: 4,
    // Which tags a source writes into.
    sql: `
      CREATE TABLE trusted_source_tags (
        trusted_source_id INTEGER NOT NULL REFERENCES trusted_sources(id) ON DELETE CASCADE,
        tag_id            INTEGER NOT NULL REFERENCES tags(id)            ON DELETE CASCADE,
        PRIMARY KEY (trusted_source_id, tag_id)
      ) STRICT, WITHOUT ROWID;

      CREATE INDEX idx_trusted_source_tags_tag ON trusted_source_tags (tag_id);
    `,
  },
  {
    version: 5,
    // The owner's list, seeded so a fresh database is usable without adding
    // sources by hand: human-translated, reviewed over years and kept current.
    // All land under one `wordpress` tag; splitting them is the owner's call.
    //
    // Rank is the file order — core first, then the large plugins, then apps
    // and meta. It decides most disagreements, so the owner reorders it.
    sql: `
      INSERT OR IGNORE INTO tags (name) VALUES ('wordpress');

      INSERT OR IGNORE INTO trusted_sources (translate_url, family, project_path, label, rank)
      VALUES
        ('https://translate.wordpress.org/projects/wp/dev/tr/default/', 'core', 'wp/dev', 'wp/dev', 1),
        ('https://translate.wordpress.org/projects/wp/dev/cc/tr/default/', 'core', 'wp/dev/cc', 'wp/dev/cc', 2),
        ('https://translate.wordpress.org/projects/wp/dev/admin/tr/default/', 'core', 'wp/dev/admin', 'wp/dev/admin', 3),
        ('https://translate.wordpress.org/projects/wp/dev/admin/network/tr/default/', 'core', 'wp/dev/admin/network', 'wp/dev/admin/network', 4),
        ('https://translate.wordpress.org/projects/wp-plugins/gutenberg/dev/tr/default/', 'plugin', 'wp-plugins/gutenberg/dev', 'wp-plugins/gutenberg/dev', 5),
        ('https://translate.wordpress.org/projects/wp-plugins/gutenberg/dev-readme/tr/default/', 'plugin', 'wp-plugins/gutenberg/dev-readme', 'wp-plugins/gutenberg/dev-readme', 6),
        ('https://translate.wordpress.org/projects/wp-plugins/woocommerce/dev/tr/default/', 'plugin', 'wp-plugins/woocommerce/dev', 'wp-plugins/woocommerce/dev', 7),
        ('https://translate.wordpress.org/projects/wp-plugins/woocommerce/dev-readme/tr/default/', 'plugin', 'wp-plugins/woocommerce/dev-readme', 'wp-plugins/woocommerce/dev-readme', 8),
        ('https://translate.wordpress.org/projects/wp-plugins/buddypress/dev/tr/default/', 'plugin', 'wp-plugins/buddypress/dev', 'wp-plugins/buddypress/dev', 9),
        ('https://translate.wordpress.org/projects/wp-plugins/buddypress/dev-readme/tr/default/', 'plugin', 'wp-plugins/buddypress/dev-readme', 'wp-plugins/buddypress/dev-readme', 10),
        ('https://translate.wordpress.org/projects/wp-plugins/bbpress/dev/tr/default/', 'plugin', 'wp-plugins/bbpress/dev', 'wp-plugins/bbpress/dev', 11),
        ('https://translate.wordpress.org/projects/wp-plugins/bbpress/dev-readme/tr/default/', 'plugin', 'wp-plugins/bbpress/dev-readme', 'wp-plugins/bbpress/dev-readme', 12),
        ('https://translate.wordpress.org/projects/wp-plugins/glotpress/dev/tr/default/', 'plugin', 'wp-plugins/glotpress/dev', 'wp-plugins/glotpress/dev', 13),
        ('https://translate.wordpress.org/projects/wp-plugins/glotpress/dev-readme/tr/default/', 'plugin', 'wp-plugins/glotpress/dev-readme', 'wp-plugins/glotpress/dev-readme', 14),
        ('https://translate.wordpress.org/projects/wp-plugins/loco-translate/dev/tr/default/', 'plugin', 'wp-plugins/loco-translate/dev', 'wp-plugins/loco-translate/dev', 15),
        ('https://translate.wordpress.org/projects/wp-plugins/loco-translate/dev-readme/tr/default/', 'plugin', 'wp-plugins/loco-translate/dev-readme', 'wp-plugins/loco-translate/dev-readme', 16),
        ('https://translate.wordpress.org/projects/wp-plugins/wordpress-seo/dev/tr/default/', 'plugin', 'wp-plugins/wordpress-seo/dev', 'wp-plugins/wordpress-seo/dev', 17),
        ('https://translate.wordpress.org/projects/wp-plugins/wordpress-seo/dev-readme/tr/default/', 'plugin', 'wp-plugins/wordpress-seo/dev-readme', 'wp-plugins/wordpress-seo/dev-readme', 18),
        ('https://translate.wordpress.org/projects/wp-plugins/advanced-custom-fields/dev/tr/default/', 'plugin', 'wp-plugins/advanced-custom-fields/dev', 'wp-plugins/advanced-custom-fields/dev', 19),
        ('https://translate.wordpress.org/projects/wp-plugins/advanced-custom-fields/dev-readme/tr/default/', 'plugin', 'wp-plugins/advanced-custom-fields/dev-readme', 'wp-plugins/advanced-custom-fields/dev-readme', 20),
        ('https://translate.wordpress.org/projects/wp-plugins/contact-form-7/dev/tr/default/', 'plugin', 'wp-plugins/contact-form-7/dev', 'wp-plugins/contact-form-7/dev', 21),
        ('https://translate.wordpress.org/projects/wp-plugins/contact-form-7/dev-readme/tr/default/', 'plugin', 'wp-plugins/contact-form-7/dev-readme', 'wp-plugins/contact-form-7/dev-readme', 22),
        ('https://translate.wordpress.org/projects/wp-themes/twentytwentyone/tr/default/', 'theme', 'wp-themes/twentytwentyone', 'wp-themes/twentytwentyone', 23),
        ('https://translate.wordpress.org/projects/apps/android/dev/tr/default/', 'apps', 'apps/android/dev', 'apps/android/dev', 24),
        ('https://translate.wordpress.org/projects/apps/android/release-notes/tr/default/', 'apps', 'apps/android/release-notes', 'apps/android/release-notes', 25),
        ('https://translate.wordpress.org/projects/apps/ios/dev/tr/default/', 'apps', 'apps/ios/dev', 'apps/ios/dev', 26),
        ('https://translate.wordpress.org/projects/apps/ios/release-notes/tr/default/', 'apps', 'apps/ios/release-notes', 'apps/ios/release-notes', 27),
        ('https://translate.wordpress.org/projects/meta/wordpress-org/tr/default/', 'meta', 'meta/wordpress-org', 'meta/wordpress-org', 28),
        ('https://translate.wordpress.org/projects/meta/rosetta/tr/default/', 'meta', 'meta/rosetta', 'meta/rosetta', 29),
        ('https://translate.wordpress.org/projects/meta/themes/tr/default/', 'meta', 'meta/themes', 'meta/themes', 30),
        ('https://translate.wordpress.org/projects/meta/plugins-v3/tr/default/', 'meta', 'meta/plugins-v3', 'meta/plugins-v3', 31),
        ('https://translate.wordpress.org/projects/meta/pattern-directory/tr/default/', 'meta', 'meta/pattern-directory', 'meta/pattern-directory', 32),
        ('https://translate.wordpress.org/projects/meta/forums/tr/default/', 'meta', 'meta/forums', 'meta/forums', 33),
        ('https://translate.wordpress.org/projects/meta/learn-wordpress/tr/default/', 'meta', 'meta/learn-wordpress', 'meta/learn-wordpress', 34),
        ('https://translate.wordpress.org/projects/meta/get-involved/tr/default/', 'meta', 'meta/get-involved', 'meta/get-involved', 35),
        ('https://translate.wordpress.org/projects/meta/wordcamp/tr/default/', 'meta', 'meta/wordcamp', 'meta/wordcamp', 36),
        ('https://translate.wordpress.org/projects/meta/openverse/tr/default/', 'meta', 'meta/openverse', 'meta/openverse', 37),
        ('https://translate.wordpress.org/projects/meta/browsehappy/tr/default/', 'meta', 'meta/browsehappy', 'meta/browsehappy', 38),
        ('https://translate.wordpress.org/projects/meta/o2/tr/default/', 'meta', 'meta/o2', 'meta/o2', 39),
        ('https://translate.wordpress.org/projects/meta/p2-breathe/tr/default/', 'meta', 'meta/p2-breathe', 'meta/p2-breathe', 40),
        ('https://translate.wordpress.org/projects/meta/wp20/tr/default/', 'meta', 'meta/wp20', 'meta/wp20', 41);

      INSERT OR IGNORE INTO trusted_source_tags (trusted_source_id, tag_id)
      SELECT s.id, (SELECT id FROM tags WHERE name = 'wordpress') FROM trusted_sources s;
    `,
  },
  {
    version: 6,
    // The general guide: TDK's spelling rules reduced to decisions a translator
    // applies, plus WordPress's title-case rule. It goes into every translation
    // request and carries the consistency a term glossary cannot express.
    get sql() {
      const body = styleGuide().replace(/'/g, "''");
      return body
        ? `INSERT INTO style_rules (tag_id, body) VALUES (NULL, '${body}');`
        : 'SELECT 1;';
    },
  },
  {
    version: 7,
    // Superseded by migration 8, which drops context from the key altogether.
    // Kept verbatim so every database passes through the same states.
    sql: `
  CREATE TEMP TABLE mem AS
    SELECT id, source_hash, tag_id, msgctxt, translation,
           ifnull(translation_plural, '') AS tp
      FROM glossary_entries WHERE pos IS NULL;
  CREATE INDEX temp.idx_mem ON mem (source_hash, tag_id);

  CREATE TEMP TABLE merge_map AS
  WITH grp AS (
    SELECT source_hash, tag_id,
           count(DISTINCT translation || char(31) || tp) AS variants,
           -- An existing context-less row is the natural survivor: keeping it
           -- means no surviving row has to change its key.
           min(CASE WHEN msgctxt IS NULL THEN id END) AS ctxless_id,
           min(id) AS any_id
      FROM mem
     GROUP BY source_hash, tag_id
    HAVING count(*) > 1 AND variants = 1)
  SELECT m.id AS drop_id, coalesce(g.ctxless_id, g.any_id) AS keep_id
    FROM grp g
    JOIN mem m ON m.source_hash = g.source_hash AND m.tag_id = g.tag_id
   WHERE m.id <> coalesce(g.ctxless_id, g.any_id);

  CREATE INDEX temp.idx_map ON merge_map (drop_id);

  -- Vouches first: they keep an entry alive, and the CASCADE below would take
  -- them with the row. The survivor keeps the later sighting.
  INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id)
  SELECT p.keep_id, s.trusted_source_id, s.translation, s.last_seen_sync_id
    FROM glossary_entry_sources s
    JOIN merge_map p ON p.drop_id = s.entry_id
   WHERE true
  ON CONFLICT (entry_id, trusted_source_id) DO UPDATE SET
    last_seen_sync_id = max(excluded.last_seen_sync_id,
                            glossary_entry_sources.last_seen_sync_id);

  -- A unit filled from a row that is about to go keeps its provenance.
  UPDATE translation_units
     SET glossary_entry_id = (SELECT keep_id FROM merge_map WHERE drop_id = glossary_entry_id)
   WHERE glossary_entry_id IN (SELECT drop_id FROM merge_map);

  DELETE FROM glossary_entries WHERE id IN (SELECT drop_id FROM merge_map);

  UPDATE glossary_entries SET msgctxt = NULL, updated_at = datetime('now')
   WHERE msgctxt IS NOT NULL AND id IN (SELECT keep_id FROM merge_map);

  DROP TABLE temp.merge_map;
  DROP TABLE temp.mem;`,
  },
  {
    version: 8,
    // Keys the glossary on what it is for: a source and a translation. Context
    // becomes a note of where a translation has been seen, so several
    // translations of one string sit side by side and matching ranks them.
    sql: `
      DROP INDEX idx_glossary_memory_key;

      CREATE TABLE glossary_entry_contexts (
        entry_id INTEGER NOT NULL REFERENCES glossary_entries(id) ON DELETE CASCADE,
        msgctxt  TEXT NOT NULL,
        PRIMARY KEY (entry_id, msgctxt)
      ) STRICT, WITHOUT ROWID;

      CREATE TEMP TABLE keeper AS
      SELECT id, msgctxt,
             min(id) OVER (PARTITION BY source_hash, tag_id, translation,
                                        ifnull(translation_plural, '')) AS keep_id
        FROM glossary_entries WHERE pos IS NULL;
      CREATE INDEX temp.idx_keeper ON keeper (id);

      INSERT OR IGNORE INTO glossary_entry_contexts (entry_id, msgctxt)
      SELECT keep_id, msgctxt FROM keeper WHERE msgctxt IS NOT NULL;

      CREATE TEMP TABLE merge_map AS
        SELECT id AS drop_id, keep_id FROM keeper WHERE id <> keep_id;
      CREATE INDEX temp.idx_map ON merge_map (drop_id);

      -- Vouches move before the rows go, or ON DELETE CASCADE takes them.
      INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id)
      SELECT p.keep_id, s.trusted_source_id, s.translation, s.last_seen_sync_id
        FROM glossary_entry_sources s
        JOIN merge_map p ON p.drop_id = s.entry_id
       WHERE true
      ON CONFLICT (entry_id, trusted_source_id) DO UPDATE SET
        last_seen_sync_id = max(excluded.last_seen_sync_id,
                                glossary_entry_sources.last_seen_sync_id);

      UPDATE translation_units
         SET glossary_entry_id = (SELECT keep_id FROM merge_map WHERE drop_id = glossary_entry_id)
       WHERE glossary_entry_id IN (SELECT drop_id FROM merge_map);

      DELETE FROM glossary_entries WHERE id IN (SELECT drop_id FROM merge_map);
      UPDATE glossary_entries SET msgctxt = NULL WHERE pos IS NULL AND msgctxt IS NOT NULL;

      CREATE UNIQUE INDEX idx_glossary_memory_key
        ON glossary_entries (source_hash, translation, ifnull(translation_plural, ''), tag_id)
        WHERE pos IS NULL;

      DROP TABLE temp.merge_map;
      DROP TABLE temp.keeper;
    `,
  },
  {
    version: 9,
    // Gives the glossary browser's `readings` subquery an index to reach a
    // string's other translations by; without one it scans the whole table.
    sql: `CREATE INDEX idx_glossary_source ON glossary_entries (source_hash, tag_id);`,
  },
  {
    version: 10,
    // `upstream` records what the service had when the project came in, which
    // separates an approved string the owner has never seen from one they
    // settled themselves.
    // Only two values, because GlotPress states status through an export filter
    // rather than a flag in the PO; a fuzzy entry reaches us with an empty
    // translation and lands as untranslated.
    //
    // `blocked` is the quality-check result, stored so the review queue can
    // filter and page on it in SQL rather than checking every row.
    sql: `
      ALTER TABLE translation_units ADD COLUMN upstream TEXT
        CHECK (upstream IN ('current','untranslated'));
      ALTER TABLE translation_units ADD COLUMN blocked INTEGER NOT NULL DEFAULT 0;
      UPDATE translation_units SET upstream = 'untranslated' WHERE upstream IS NULL;
      CREATE INDEX idx_unit_queue ON translation_units (project_id, state, blocked);
      CREATE INDEX idx_unit_upstream ON translation_units (project_id, upstream);
    `,
  },
  {
    version: 11,
    // What the model has already been asked, so the same question is not paid
    // for twice. A string like `Theme Description` turns up in project after
    // project; without this, each one buys the same answer again.
    //
    // The key is the exact bytes of the question, whitespace included. Folding
    // it would make a cached answer apply to a string it was never asked about,
    // and a trailing space is precisely the defect this tool hunts.
    //
    // `rules_hash` is the style guide the answer was given under, so editing the
    // guide retires the answers rather than reusing opinions formed under rules
    // that no longer hold.
    sql: `
      CREATE TABLE ai_memory (
        id          INTEGER PRIMARY KEY,
        kind        TEXT NOT NULL CHECK (kind IN ('translation','judgement')),
        key_hash    TEXT NOT NULL,
        rules_hash  TEXT NOT NULL,
        source_text TEXT NOT NULL,              -- verbatim, so the panel can read it
        question    TEXT NOT NULL,              -- JSON: exactly what was asked
        answer      TEXT NOT NULL,              -- JSON: exactly what came back
        model       TEXT,
        uses        INTEGER NOT NULL DEFAULT 0,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        used_at     TEXT
      ) STRICT;

      CREATE UNIQUE INDEX idx_ai_memory_key ON ai_memory (kind, key_hash, rules_hash);
      CREATE INDEX idx_ai_memory_source ON ai_memory (source_text);
    `,
  },
  {
    version: 12,
    // A source is a project, not a URL. `translate_url` was the only unique
    // column, so the same project added by another spelling of its address —
    // without the locale segment, through the locale listing page, with a query
    // string — became a second row, synced twice and vouching for its own
    // entries twice.
    //
    // Duplicates are merged rather than deleted: `glossary_entry_sources` keys on
    // `trusted_source_id`, and dropping a row would take real vouches with it.
    // The lowest id survives, being the one the owner added first.
    sql: `
      CREATE TEMP TABLE keeper AS
        SELECT project_path, min(id) AS keep_id
          FROM trusted_sources GROUP BY project_path;

      UPDATE OR IGNORE glossary_entry_sources
         SET trusted_source_id = (
               SELECT keep_id FROM keeper k
                 JOIN trusted_sources s ON s.project_path = k.project_path
                WHERE s.id = glossary_entry_sources.trusted_source_id)
       WHERE trusted_source_id NOT IN (SELECT keep_id FROM keeper);

      INSERT OR IGNORE INTO trusted_source_tags (trusted_source_id, tag_id)
        SELECT k.keep_id, t.tag_id
          FROM trusted_source_tags t
          JOIN trusted_sources s ON s.id = t.trusted_source_id
          JOIN keeper k ON k.project_path = s.project_path
         WHERE t.trusted_source_id <> k.keep_id;

      DELETE FROM trusted_sources WHERE id NOT IN (SELECT keep_id FROM keeper);

      CREATE UNIQUE INDEX idx_trusted_source_path ON trusted_sources (project_path);

      DROP TABLE temp.keeper;
    `,
  },
  {
    version: 13,
    // A trusted source with no tag contributes nothing: `syncTrustedSource` loops
    // over its tags, so an empty list skips every unit and the run still reports
    // success. Sources added through the panel were created without any, so they
    // synced cleanly and imported zero entries.
    //
    // Repaired to the seeded tag, which is where everything starts before the
    // owner splits it.
    sql: `
      INSERT INTO trusted_source_tags (trusted_source_id, tag_id)
        SELECT s.id, (SELECT id FROM tags ORDER BY name = 'wordpress' DESC, id LIMIT 1)
          FROM trusted_sources s
         WHERE NOT EXISTS (SELECT 1 FROM trusted_source_tags t WHERE t.trusted_source_id = s.id)
           AND EXISTS (SELECT 1 FROM tags);
    `,
  },
  {
    version: 14,
    // AI CLI Agents settings and execution configuration.
    // Supports claude, codex, opencode, agy via direct bash shell calls.
    sql: `
      CREATE TABLE IF NOT EXISTS ai_agents (
        id            TEXT PRIMARY KEY,
        name          TEXT NOT NULL,
        command       TEXT NOT NULL,
        model         TEXT,
        default_model TEXT NOT NULL,
        enabled       INTEGER NOT NULL DEFAULT 1,
        icon          TEXT NOT NULL,
        bash_sample   TEXT NOT NULL,
        description   TEXT NOT NULL
      ) STRICT;

      INSERT OR IGNORE INTO ai_agents (id, name, command, model, default_model, enabled, icon, bash_sample, description)
      VALUES
        ('claude', 'Claude Code CLI', 'claude', 'claude-3-7-sonnet-20250219', 'claude-3-7-sonnet-20250219', 1, '🟣', 'claude -p --tools "" --model claude-3-7-sonnet-20250219 "<prompt>"', 'Anthropic Claude Code CLI aracı. Bash kabuğu üzerinden doğrudan çalıştırılır.'),
        ('codex', 'OpenAI Codex CLI', 'codex', 'gpt-4o', 'gpt-4o', 1, '⚡', 'codex exec --sandbox read-only -m gpt-4o --output-schema schema.json "<prompt>"', 'OpenAI Codex CLI ortamı. Salt okunur korumalı şema çıktısıyla çalışır.'),
        ('opencode', 'OpenCode CLI', 'opencode', 'zai-coding-plan/glm-5.3-flash', 'zai-coding-plan/glm-5.3-flash', 1, '💻', 'opencode run --format json --agent wp-translator --model zai-coding-plan/glm-5.3-flash < /dev/null', 'OpenCode CLI ortamı. Stdin kapatılarak (< /dev/null) ve json çıktı formatıyla çalışır.'),
        ('agy', 'Antigravity CLI (agy)', 'agy', 'gemini-3.8-flash-low', 'gemini-3.8-flash-low', 1, '✨', 'agy -m gemini-3.8-flash-low --json-schema schema.json -p "<prompt>"', 'Google Antigravity CLI. Gemini abonelik modelleriyle şema tabanlı çeviri yapar.');
    `,
  },
  {
    version: 15,
    // GlotPress live statistics for trusted sources.
    // Tracks translated, fuzzy, waiting, untranslated counts and completion percent.
    sql: `
      ALTER TABLE trusted_sources ADD COLUMN translated INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trusted_sources ADD COLUMN fuzzy INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trusted_sources ADD COLUMN waiting INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trusted_sources ADD COLUMN untranslated INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trusted_sources ADD COLUMN total_strings INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE trusted_sources ADD COLUMN percent INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    version: 16,
    // Distinguish official glossary terms from owner-created terms.
    sql: `
      ALTER TABLE glossary_entries ADD COLUMN is_official INTEGER NOT NULL DEFAULT 0;
      UPDATE glossary_entries SET is_official = 1 WHERE pos IS NOT NULL;
    `,
  },
  {
    version: 17,
    // Key-value application settings table, seeded with WordPress.org authentication cookie.
    sql: `
      CREATE TABLE IF NOT EXISTS app_settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      INSERT OR IGNORE INTO app_settings (key, value)
      VALUES ('wporg_cookie', 'wporg_locale=en_US; wporg_sec=trkr%7C1794852283%7CaWjZZEsoOynTJtql9WTBwfC30IqtutsebmkrRD5EPto%7C473ef2a9c43b791f8da3b4763258d17f6ad447af08e5f3f6cd17b36a1adb2da1; wporg_logged_in=trkr%7C1794852283%7CaWjZZEsoOynTJtql9WTBwfC30IqtutsebmkrRD5EPto%7C97fde79b2bad142e2a92aed87d8c8b6a5124b9a9f286ef8b1f236fc987d4eb22; wordpress_test_cookie=WP%20Cookie%20check');
    `,
  },
  {
    version: 18,
    // System and GlotPress operational logs with 7-day retention.
    sql: `
      CREATE TABLE IF NOT EXISTS system_logs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        level      TEXT NOT NULL CHECK (level IN ('error', 'warn', 'info')),
        category   TEXT NOT NULL,
        message    TEXT NOT NULL,
        details    TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_system_logs_created_at ON system_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_system_logs_level ON system_logs(level);
    `,
  },
  {
    version: 19,
    // Preserve exact identities while allowing indexed source variant lookups.
    sql: `CREATE INDEX idx_glossary_variant ON glossary_entries
      (source_variant_hash(source_text, source_plural), tag_id) WHERE pos IS NULL;`,
  },
  {
    version: 20,
    // Durable audit trail of every queue decision (not subject to the 7-day
    // system_logs retention), and removal of the placeholder cookie migration 17
    // seeded: it is not a real session, yet made a fresh install pass the
    // "cookie configured" check and then fail with confusing auth errors.
    sql: `
      CREATE TABLE queue_actions (
        id             INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at     TEXT NOT NULL DEFAULT (datetime('now')),
        run_id         TEXT NOT NULL,
        mode           TEXT NOT NULL,
        project_path   TEXT NOT NULL,
        slug           TEXT NOT NULL,
        translation_id INTEGER NOT NULL,
        source         TEXT NOT NULL,
        translation    TEXT NOT NULL,
        action         TEXT NOT NULL,
        verdict        TEXT,
        basis          TEXT,
        engine         TEXT,
        model          TEXT,
        reason         TEXT,
        expected       TEXT,
        proposal       TEXT,
        http_error     TEXT
      ) STRICT;
      CREATE INDEX idx_queue_actions_created_at ON queue_actions(created_at);
      CREATE INDEX idx_queue_actions_translation ON queue_actions(translation_id);
      CREATE INDEX idx_queue_actions_run ON queue_actions(run_id);
      CREATE INDEX idx_queue_actions_action ON queue_actions(action);

      DELETE FROM app_settings
       WHERE key = 'wporg_cookie'
         AND value = 'wporg_locale=en_US; wporg_sec=trkr%7C1794852283%7CaWjZZEsoOynTJtql9WTBwfC30IqtutsebmkrRD5EPto%7C473ef2a9c43b791f8da3b4763258d17f6ad447af08e5f3f6cd17b36a1adb2da1; wporg_logged_in=trkr%7C1794852283%7CaWjZZEsoOynTJtql9WTBwfC30IqtutsebmkrRD5EPto%7C97fde79b2bad142e2a92aed87d8c8b6a5124b9a9f286ef8b1f236fc987d4eb22; wordpress_test_cookie=WP%20Cookie%20check';
    `,
  },
  {
    version: 21,
    // Indexes for statements that run on the request path (AGENTS.md section 2:
    // no table scans while an HTTP request is being served), plus the upstream
    // translation the inspector shows next to the owner's edit.
    //
    // idx_glossary_list         the glossary page walks it in ORDER BY order
    //                           (source_text, tag_id, pos) and stops at LIMIT.
    // idx_glossary_trusted      partial: the sweeps that delete trusted entries
    //                           no source vouches for read only those rows.
    // idx_glossary_fold         partial expression index for the terminology
    //                           lookup in the inspector (`fold(source_text) = fold(?)`).
    //
    // CAVEAT for idx_glossary_fold and for idx_glossary_variant (migration 19):
    // an expression index stores the OUTPUT of an application-defined function
    // (`fold`, `source_variant_hash`, registered in src/db/open.ts). If that
    // function's output ever changes (a new folding rule, a different edge-mark
    // set in `variantText`), the stored keys no longer match what queries
    // compute and lookups silently miss. Such a change needs a new migration
    // that runs REINDEX on those indexes. test/index-functions.test.ts pins the
    // outputs so an accidental change fails a test instead.
    //
    // upstream_msgstr(_plural) keep what translate.wordpress.org had when the
    // catalogue was imported or reloaded. They are written only by import, never
    // by an edit; existing projects hold NULL until reloaded.
    sql: `
      CREATE INDEX idx_glossary_list ON glossary_entries (source_text, tag_id, pos);
      CREATE INDEX idx_glossary_trusted ON glossary_entries (tag_id) WHERE origin = 'trusted';
      CREATE INDEX idx_glossary_fold ON glossary_entries (fold(source_text)) WHERE pos IS NOT NULL;
      ALTER TABLE translation_units ADD COLUMN upstream_msgstr TEXT;
      ALTER TABLE translation_units ADD COLUMN upstream_msgstr_plural TEXT;
    `,
  },
  {
    version: 22,
    // Case-insensitive terminology lookup (src/glossary/terminology.ts). Migration
    // 19's idx_glossary_variant is partial to `pos IS NULL` (translation memory),
    // so term rows (`pos IS NOT NULL`) get their own index on the same
    // `source_variant_hash` expression. The plural is deliberately left out
    // (`source_variant_hash(source_text, NULL)`): a term row that carries a
    // source_plural is still found by its singular text.
    //
    // CAVEAT: as for migration 19 and 21, the stored keys are the OUTPUT of
    // `source_variant_hash`; a change to `variantText` needs a migration that
    // runs REINDEX on this index too (test/index-functions.test.ts pins it).
    //
    // idx_glossary_memory_list: the glossary page's ORDER BY is now total
    // (`source_text, tag_id, pos, id`). For the translation-memory view (pos IS NULL,
    // so pos is constant) SQLite cannot finish that order from idx_glossary_list
    // without a temp b-tree; this partial index serves it.
    sql: `
      CREATE INDEX idx_glossary_term_variant ON glossary_entries
        (source_variant_hash(source_text, NULL), tag_id) WHERE pos IS NOT NULL;
      CREATE INDEX idx_glossary_memory_list ON glossary_entries
        (source_text, tag_id, id) WHERE pos IS NULL;
    `,
  },
  {
    version: 23,
    // Columns behind the owner's screen-by-screen specification.
    //
    // translation_units.suggestion: an unreviewed translate.wordpress.org
    //   submission ('waiting' or 'fuzzy') that import/reload fetched through the
    //   status-filtered exports. The unfiltered export carries such an entry with
    //   an empty msgstr, so `upstream` stays 'untranslated' for it; the unit lands
    //   in `review`, never `ok`. NULL once the unit is reloaded without one.
    // glossary_entries.ignored: a Terim Bankası (trusted, pos IS NULL) row the
    //   owner switched off. It stays listed but is never used to fill, to judge
    //   or as prompt terminology.
    // glossary_entries.provenance: where a Sözlük (pos IS NOT NULL) row came
    //   from. Rows that predate the column are 'wporg' when official and
    //   'manual' otherwise, because their history was not recorded.
    // ai_memory.engine: the CLI tool that produced the answer (NULL for rows
    //   stored before the column existed).
    // ai_memory.variant_hash: an opaque application-computed key of the
    //   edge-punctuation/case variant of a translation question, so "Search..."
    //   can reuse the answer stored for "search". NULL for judgements and for
    //   rows stored before the column existed; those simply have no fallback.
    sql: `
      ALTER TABLE translation_units ADD COLUMN suggestion TEXT
        CHECK (suggestion IN ('waiting','fuzzy'));
      ALTER TABLE glossary_entries ADD COLUMN ignored INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE glossary_entries ADD COLUMN provenance TEXT
        CHECK (provenance IN ('wporg','termbank','project','manual'));
      UPDATE glossary_entries
         SET provenance = CASE WHEN is_official = 1 THEN 'wporg' ELSE 'manual' END
       WHERE pos IS NOT NULL;
      ALTER TABLE ai_memory ADD COLUMN engine TEXT;
      ALTER TABLE ai_memory ADD COLUMN variant_hash TEXT;
      CREATE INDEX idx_ai_memory_variant ON ai_memory (kind, variant_hash, rules_hash)
        WHERE variant_hash IS NOT NULL;
    `,
  },
  {
    version: 24,
    // Skeleton matching (src/glossary/match.ts): a unit made only of printf
    // placeholders and separators (`%s / %d`) finds rows of the same placeholder
    // sequence. Partial on NOT NULL: nearly every row has no skeleton, and a
    // lookup by `= ?` implies it.
    //
    // CAVEAT: as for migrations 19, 21 and 22, the stored keys are the OUTPUT of
    // `source_skeleton_hash`; changing `skeletonOf` needs a migration that runs
    // REINDEX (test/index-functions.test.ts pins it).
    sql: `
      CREATE INDEX idx_glossary_skeleton ON glossary_entries
        (source_skeleton_hash(source_text, source_plural))
        WHERE source_skeleton_hash(source_text, source_plural) IS NOT NULL;
    `,
  },
  {
    version: 25,
    // Local cache of make.wordpress.org/polyglots/ tr_TR locale editor/review
    // requests so opening the screen never scrapes on every visit and scans
    // only fetch entries from the previous scan forward (plus open rows' URLs).
    sql: `
      CREATE TABLE polyglots_requests (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        wp_post_id   INTEGER NOT NULL UNIQUE,
        title        TEXT NOT NULL,
        url          TEXT NOT NULL,
        published_at TEXT NOT NULL,
        modified_at  TEXT NOT NULL,
        author       TEXT NOT NULL DEFAULT '',
        status       TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
        content_text TEXT NOT NULL DEFAULT '',
        fetched_at   TEXT NOT NULL DEFAULT (datetime('now'))
      ) STRICT;
      CREATE INDEX idx_polyglots_published_at ON polyglots_requests (published_at DESC, wp_post_id DESC);
      CREATE INDEX idx_polyglots_status_published ON polyglots_requests (status, published_at DESC);
    `,
  },
  {
    version: 26,
    // A completion run owns one particular project row, even if SQLite later
    // reuses its numeric id. Deleting the project also deletes this ownership.
    sql: `
      CREATE TABLE completion_project_owners (
        project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
        token TEXT NOT NULL UNIQUE
      ) STRICT;
    `,
  },
  {
    version: 27,
    // Requests out at once per AI tool, set in Settings. Existing rows get 3.
    sql: `
      ALTER TABLE ai_agents ADD COLUMN lanes INTEGER NOT NULL DEFAULT 3 CHECK (lanes BETWEEN 1 AND 10);
    `,
  },
  {
    version: 28,
    // Persisted progress of the queue and completer runs, so an interrupted run
    // can be resumed (src/db/pipeline.ts). Only the latest run per kind is kept.
    //
    // pipeline_projects.rank orders the listing (working first, done and skipped
    // last); it is generated from the status so it cannot drift from it.
    // pipeline_unknown holds queue translation ids whose write left this machine
    // and whose outcome is not known; they are never sent again by a resume.
    sql: `
      CREATE TABLE pipeline_runs (
        id          TEXT PRIMARY KEY,
        kind        TEXT NOT NULL UNIQUE CHECK (kind IN ('completion','queue')),
        status      TEXT NOT NULL CHECK (status IN ('running','stopped','done','error')),
        config      TEXT NOT NULL,
        error       TEXT,
        created_at  TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at  TEXT NOT NULL DEFAULT (datetime('now')),
        finished_at TEXT
      ) STRICT;

      CREATE TABLE pipeline_projects (
        id               INTEGER PRIMARY KEY,
        run_id           TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
        ordinal          INTEGER NOT NULL,
        project_path     TEXT NOT NULL,
        family           TEXT NOT NULL CHECK (family IN ('plugin','theme','patterns')),
        slug             TEXT NOT NULL,
        name             TEXT NOT NULL,
        url              TEXT NOT NULL,
        status           TEXT NOT NULL DEFAULT 'queued'
                         CHECK (status IN ('queued','working','done','skipped','failed','unverified')),
        rank             INTEGER GENERATED ALWAYS AS (CASE status
                           WHEN 'working' THEN 0 WHEN 'unverified' THEN 1 WHEN 'failed' THEN 2
                           WHEN 'queued' THEN 3 WHEN 'done' THEN 4 ELSE 5 END) VIRTUAL,
        note             TEXT,
        side             TEXT CHECK (side IN ('stable','dev')),
        read_exports     INTEGER NOT NULL DEFAULT 0,
        card_percent     REAL,
        effective_percent REAL,
        remaining        INTEGER,
        waiting          INTEGER,
        strings_total    INTEGER,
        percent_before   REAL,
        percent_after    REAL,
        work_total       INTEGER NOT NULL DEFAULT 0,
        work_done        INTEGER NOT NULL DEFAULT 0,
        sent             INTEGER NOT NULL DEFAULT 0,
        approved         INTEGER NOT NULL DEFAULT 0,
        rejected         INTEGER NOT NULL DEFAULT 0,
        updated          INTEGER NOT NULL DEFAULT 0,
        left_count       INTEGER NOT NULL DEFAULT 0,
        dropped          INTEGER NOT NULL DEFAULT 0,
        UNIQUE (run_id, project_path)
      ) STRICT;
      CREATE INDEX idx_pipeline_projects_list ON pipeline_projects (run_id, rank, ordinal);

      CREATE TABLE pipeline_subprojects (
        id             INTEGER PRIMARY KEY,
        project_id     INTEGER NOT NULL REFERENCES pipeline_projects(id) ON DELETE CASCADE,
        run_id         TEXT NOT NULL,
        project_path   TEXT NOT NULL,
        queue_status   TEXT CHECK (queue_status IN ('waiting','fuzzy')),
        status         TEXT NOT NULL DEFAULT 'queued'
                       CHECK (status IN ('queued','imported','translating','ready','sending','sent','failed','skipped','unverified')),
        current_count      INTEGER NOT NULL DEFAULT 0,
        waiting_count      INTEGER NOT NULL DEFAULT 0,
        fuzzy_count        INTEGER NOT NULL DEFAULT 0,
        untranslated_count INTEGER NOT NULL DEFAULT 0,
        before_current     INTEGER,
        work_total     INTEGER NOT NULL DEFAULT 0,
        work_done      INTEGER NOT NULL DEFAULT 0,
        sent           INTEGER NOT NULL DEFAULT 0,
        approved       INTEGER NOT NULL DEFAULT 0,
        rejected       INTEGER NOT NULL DEFAULT 0,
        updated        INTEGER NOT NULL DEFAULT 0,
        left_count     INTEGER NOT NULL DEFAULT 0,
        dropped        INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE UNIQUE INDEX idx_pipeline_subprojects_ref
        ON pipeline_subprojects (project_id, project_path, ifnull(queue_status, ''));
      CREATE INDEX idx_pipeline_subprojects_status ON pipeline_subprojects (run_id, status);

      CREATE TABLE pipeline_unknown (
        run_id         TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE,
        translation_id INTEGER NOT NULL,
        PRIMARY KEY (run_id, translation_id)
      ) STRICT, WITHOUT ROWID;
    `,
  },
  {
    version: 29,
    // A Sözlük row (pos IS NOT NULL) is now unique on source, translation and
    // part of speech whatever its tag, so existing duplicates are merged first.
    // An "own" row (not purely official: is_official = 0 or a provenance other
    // than wporg) survives before an official one, then the lowest id. The
    // survivor takes the group's official flag and its notes and keeps its own
    // provenance (a NULL one is written out as what it displayed as, so raising
    // the flag cannot turn an owner row into a purely official one).
    //
    // `variantText` changed with this version (edge marks), so the two variant
    // indexes are rebuilt. ai_memory.variant_hash holds keys computed by the old
    // function; those for sources with a `?` would answer the question without
    // it, so they are dropped.
    sql: `
      -- Declared INTEGER: an untyped column of CREATE TABLE AS cannot be searched
      -- by its index when compared with a rowid.
      CREATE TEMP TABLE term_dup (id INTEGER PRIMARY KEY, keep_id INTEGER NOT NULL, ord INTEGER NOT NULL);
      INSERT INTO term_dup (id, keep_id, ord)
        SELECT id, keep_id, CASE WHEN id = keep_id THEN 0 ELSE id END AS ord
          FROM (
            SELECT id,
                   first_value(id) OVER (
                     PARTITION BY source_hash, translation, pos
                     ORDER BY (is_official = 0 OR ifnull(provenance, 'wporg') <> 'wporg') DESC, id
                   ) AS keep_id,
                   count(*) OVER (PARTITION BY source_hash, translation, pos) AS n
              FROM glossary_entries
             WHERE pos IS NOT NULL)
         WHERE n > 1;
      CREATE INDEX temp.idx_term_dup_keep ON term_dup (keep_id, ord);

      CREATE TEMP TABLE term_note (keep_id INTEGER PRIMARY KEY, note TEXT NOT NULL);
      INSERT INTO term_note (keep_id, note)
        SELECT DISTINCT keep_id,
               group_concat(note, char(10)) OVER (
                 PARTITION BY keep_id ORDER BY ord
                 ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING
               ) AS note
          FROM (
            SELECT d.keep_id, g.note, min(d.ord) AS ord
              FROM term_dup d CROSS JOIN glossary_entries g ON g.id = d.id
             WHERE g.note <> ''
             GROUP BY d.keep_id, g.note);

      UPDATE glossary_entries
         SET provenance = ifnull(provenance, CASE WHEN is_official = 1 THEN 'wporg' ELSE 'manual' END),
             is_official = (SELECT max(g.is_official) FROM term_dup d
                             CROSS JOIN glossary_entries g ON g.id = d.id
                             WHERE d.keep_id = glossary_entries.id),
             translation_plural = ifnull(translation_plural, (
               SELECT g.translation_plural FROM term_dup d
                CROSS JOIN glossary_entries g ON g.id = d.id
                WHERE d.keep_id = glossary_entries.id AND g.translation_plural IS NOT NULL
                ORDER BY d.ord LIMIT 1)),
             source_plural = ifnull(source_plural, (
               SELECT g.source_plural FROM term_dup d
                CROSS JOIN glossary_entries g ON g.id = d.id
                WHERE d.keep_id = glossary_entries.id AND g.source_plural IS NOT NULL
                ORDER BY d.ord LIMIT 1)),
             note = ifnull((SELECT n.note FROM term_note n WHERE n.keep_id = glossary_entries.id), note)
       WHERE id IN (SELECT keep_id FROM term_dup);

      -- Suggestions and prompt terms still read Sözlük by tag, so a row that stood
      -- under several goes to the default one, which every project reads.
      CREATE TEMP TABLE term_spread (id INTEGER PRIMARY KEY);
      INSERT INTO term_spread (id)
        SELECT d.keep_id FROM term_dup d CROSS JOIN glossary_entries g ON g.id = d.id
         GROUP BY d.keep_id HAVING count(DISTINCT g.tag_id) > 1;

      DELETE FROM term_dup WHERE id = keep_id;

      INSERT INTO glossary_entry_sources (entry_id, trusted_source_id, translation, last_seen_sync_id)
      SELECT d.keep_id, s.trusted_source_id, s.translation, s.last_seen_sync_id
        FROM glossary_entry_sources s
        JOIN term_dup d ON d.id = s.entry_id
       WHERE true
      ON CONFLICT (entry_id, trusted_source_id) DO UPDATE SET
        last_seen_sync_id = max(excluded.last_seen_sync_id,
                                glossary_entry_sources.last_seen_sync_id);

      INSERT OR IGNORE INTO glossary_entry_contexts (entry_id, msgctxt)
      SELECT d.keep_id, c.msgctxt
        FROM term_dup d CROSS JOIN glossary_entry_contexts c ON c.entry_id = d.id;

      UPDATE translation_units
         SET glossary_entry_id = (SELECT keep_id FROM term_dup WHERE id = glossary_entry_id)
       WHERE glossary_entry_id IN (SELECT id FROM term_dup);

      DELETE FROM glossary_entries WHERE id IN (SELECT id FROM term_dup);

      UPDATE glossary_entries
         SET tag_id = (SELECT id FROM tags ORDER BY name = 'wordpress' DESC, id LIMIT 1)
       WHERE id IN (SELECT id FROM term_spread);

      DROP TABLE temp.term_spread;
      DROP TABLE temp.term_dup;
      DROP TABLE temp.term_note;

      DROP INDEX idx_glossary_term_key;
      CREATE UNIQUE INDEX idx_glossary_term_key
        ON glossary_entries (source_hash, pos, translation)
        WHERE pos IS NOT NULL;

      REINDEX idx_glossary_variant;
      REINDEX idx_glossary_term_variant;

      UPDATE ai_memory SET variant_hash = NULL
       WHERE variant_hash IS NOT NULL AND instr(source_text, '?') > 0;
    `,
  },
  {
    version: 30,
    // Sözlük stands on its own (owner decision): it is no longer synced with the
    // official WordPress Turkish glossary nor compared with it. An official row
    // goes when the owner holds the term in any casing or edge form; the rest
    // become ordinary rows (`provenance` still says where they came from).
    sql: `
      DELETE FROM glossary_entries
       WHERE id IN (
         SELECT o.id FROM glossary_entries o
          WHERE o.pos IS NOT NULL AND o.is_official = 1 AND ifnull(o.provenance, 'wporg') = 'wporg'
            AND EXISTS (
              SELECT 1 FROM glossary_entries g
               WHERE source_variant_hash(g.source_text, NULL) = source_variant_hash(o.source_text, NULL)
                 AND g.pos IS NOT NULL
                 AND (g.is_official = 0 OR ifnull(g.provenance, 'wporg') <> 'wporg')));

      UPDATE glossary_entries SET provenance = ifnull(provenance, 'wporg'), is_official = 0
       WHERE pos IS NOT NULL AND is_official = 1;
    `,
  },
  {
    version: 31,
    // Sözlük in lowercase (owner decision): one row per source and translation,
    // whatever their case, part of speech or plural. Names, abbreviations and
    // date formats keep their capitals in the translation (`term_translation`).
    // Of several equal rows the one with a plural stays, then the one spelled
    // with the most capitals (`WordPress.org`), then the lowest id; it takes the
    // others' notes, and the default tag when they stood under several. `fold` (all
    // four i's are one, so `API` equals `api`) is in the index: see the REINDEX
    // caveat above.
    sql: `
      DROP INDEX idx_glossary_term_key;
      ${LOWER_TERMS_SQL}
      CREATE UNIQUE INDEX idx_glossary_term_key
        ON glossary_entries (source_text, fold(translation))
        WHERE pos IS NOT NULL;
    `,
  },
  {
    version: 32,
    // Edge marks are not part of a Sözlük term (owner decision): `settings:` is
    // stored as `settings` and merged with it. Same steps as 31, which now
    // strips the marks too; this brings along the databases that took 31 before it
    // did, and leaves the capitals in their translations alone. There are also more marks now
    // (`;`, `/`, `=`, `*`, `~`, every arrow and sign, as a character or an entity),
    // so the stored variant keys are rebuilt, those of AI memory included.
    sql: `
      REINDEX idx_glossary_variant;
      REINDEX idx_glossary_term_variant;
      UPDATE ai_memory SET variant_hash = memory_variant_key(source_text, question)
       -- Only a text with something else than a letter or digit at an end can have changed.
       WHERE kind = 'translation' AND variant_hash IS NOT NULL AND (source_text GLOB '[^A-Za-z0-9]*' OR source_text GLOB '*[^A-Za-z0-9]')
         AND variant_hash IS NOT memory_variant_key(source_text, question);

      DROP INDEX idx_glossary_term_key;
      ${termsSql('bare_translation', 'AND (term_source(source_text) <> source_text OR term_source(source_plural) <> source_plural)')}
      CREATE UNIQUE INDEX idx_glossary_term_key
        ON glossary_entries (source_text, fold(translation))
        WHERE pos IS NOT NULL;
    `,
  },
];

export const latestVersion = migrations[migrations.length - 1]!.version;

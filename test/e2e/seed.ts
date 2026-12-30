const R = new URL('../../src', import.meta.url).pathname;
const { openDb } = await import(`${R}/db/open.ts`);
const { importProject, setProjectTags } = await import(`${R}/project/import.ts`);
const { sourceHash } = await import(`${R}/glossary/key.ts`);
const { applyGlossary } = await import(`${R}/glossary/match.ts`);
const db = openDb(process.argv[2]);
db.prepare(`UPDATE ai_agents SET command = '/nonexistent/' || id`).run();
db.prepare(`INSERT INTO tags (name) VALUES ('woocommerce')`).run();
const g = db.prepare(`INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, pos, note, is_official, provenance) VALUES (?,?,?,?,?,?,?,?,?)`);
// Sözlük (pos NOT NULL)
g.run(sourceHash('search'), 'search', 1, 'Ara', 'owner', 'verb', null, 0, 'manual');
g.run(sourceHash('post'), 'post', 1, 'yazı', 'owner', 'noun', null, 1, 'wporg');
g.run(sourceHash('post'), 'post', 1, 'gönder', 'owner', 'verb', null, 0, 'manual');
// Terim Bankası (pos NULL)
db.prepare(`INSERT INTO trusted_sources (translate_url, family, project_path, label, rank, translated, fuzzy, waiting, untranslated, total_strings, percent, last_synced_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,datetime('now'))`)
  .run('https://translate.wordpress.org/projects/wp-plugins/woocommerce/stable/tr/default/', 'plugin', 'wp-plugins/woocommerce/stable', 'WooCommerce', 1, 900, 5, 10, 85, 1000, 90);
db.prepare(`INSERT INTO trusted_source_tags VALUES (1, 2)`).run();
const tb = (s: string, t: string, ign = 0) => {
  const id = db.prepare(`INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, origin, ignored) VALUES (?,?,?,?, 'trusted', ?)`).run(sourceHash(s), s, 1, t, ign).lastInsertRowid;
  db.prepare(`INSERT INTO glossary_entry_sources VALUES (?, 1, ?, 1)`).run(id, t);
};
tb('Save changes', 'Değişiklikleri kaydet'); tb('Settings', 'Ayarlar'); tb('Settings', 'Seçenekler'); tb('Delete ', 'Sil ', 1); tb('İnsan test', 'İnsan Irmak');
for (let i = 0; i < 130; i += 1) tb(`Term ${i}`, `Terim ${i}`);
const units = [
  { msgid: 'Save changes' }, { msgid: 'Search...' }, { msgid: 'post' }, { msgid: 'Settings' },
  { msgid: 'Hello %s', msgstr: 'Merhaba %s', extractedComments: 'translators: %s is a name', refs: 'inc/a.php:10' },
  { msgid: 'One item', msgidPlural: '%d items', msgstr: '%d öge', msgstrPlural: '%d öge' },
  { msgid: 'Waiting one', msgstr: 'Bekleyen bir', suggestion: 'waiting' }, { msgid: 'Fuzzy one', msgstr: 'Bulanık bir', suggestion: 'fuzzy' },
  { msgid: 'Nothing here' }, { msgid: 'Install', msgstr: 'Kur' },
].map((u, ordinal) => ({ ordinal, ...u }));
for (let i = 0; i < 120; i += 1) units.push({ ordinal: units.length, msgid: `Filler string ${i}` } as never);
const p = importProject(db, { family: 'plugin', projectPath: 'wp-plugins/demo/stable', translateUrl: 'https://translate.wordpress.org/projects/wp-plugins/demo/stable/tr/default/', slug: 'demo', name: 'Demo Eklenti', subProject: 'stable' }, { headers: {}, units } as never);
setProjectTags(db, p, [1]);
console.log('match', JSON.stringify(applyGlossary(db, p)));
importProject(db, { family: 'theme', projectPath: 'wp-themes/demo-theme', translateUrl: 'https://translate.wordpress.org/projects/wp-themes/demo-theme/tr/default/', slug: 'demo-theme', name: 'Demo Tema' }, { headers: {}, units: [{ ordinal: 0, msgid: 'Install', msgstr: 'Kur' }, { ordinal: 1, msgid: 'Menu', msgstr: 'Menü' }] } as never);
const m = db.prepare(`INSERT INTO ai_memory (kind, key_hash, rules_hash, source_text, question, answer, model, engine, uses) VALUES (?,?,?,?,?,?,?,?,?)`);
m.run('translation', 'k1', 'r', 'Hello world', '{}', JSON.stringify({ t: 'Merhaba dünya' }), 'glm', 'opencode', 3);
m.run('translation', 'k2', 'r', 'Human', '{}', JSON.stringify({ t: 'İnsan' }), 'gpt-4o', 'codex', 0);
m.run('judgement', 'k3', 'r', 'Save', '{}', JSON.stringify({ verdict: 'agreed', reason: 'Kurallara uygun.' }), 'glm', 'opencode', 1);
db.prepare(`INSERT INTO system_logs (level, category, message) VALUES ('info','translate','örnek kayıt'), ('error','judge','örnek hata')`).run();
db.prepare(`INSERT INTO queue_actions (run_id, mode, project_path, slug, translation_id, source, translation, action, verdict, basis, engine, model, reason) VALUES ('r1','dry_run','wp-plugins/x/stable','x',1,'Save','Kaydet','approve','exact','glossary',NULL,NULL,NULL), ('r1','dry_run','wp-plugins/x/stable','x',2,'Bad','Kötü','reject','flagged','model','opencode','glm','yanlış anlam')`).run();
// A stopped completion run, so "İşlemdeki Projeler" shows with its resume banner.
const { replaceRun, storedProjects, setSubCounts, finishRun } = await import(`${R}/db/pipeline.ts`);
replaceRun(db, { id: 'p1', kind: 'completion', config: { engine: 'opencode' }, projects: [{ projectPath: 'wp-plugins/yarim', family: 'plugin', slug: 'yarim', name: 'Yarım Kalan', url: 'https://translate.wordpress.org/locale/tr/default/wp-plugins/yarim/' }] });
setSubCounts(db, { projectId: storedProjects(db, 'p1')[0]!.id, path: 'wp-plugins/yarim/stable' }, { current: 6, waiting: 1, fuzzy: 0, untranslated: 3 });
finishRun(db, 'p1', 'stopped', null);
replaceRun(db, { id: 'p2', kind: 'queue', config: { engine: 'codex', model: 'stored-model', autoApprove: true, autoReject: false, autoUpdate: true }, projects: [{ projectPath: 'wp-plugins/kuyrukta', family: 'plugin', slug: 'kuyrukta', name: 'Kuyrukta Kalan', url: 'https://translate.wordpress.org/locale/tr/default/wp-plugins/kuyrukta/' }] });
finishRun(db, 'p2', 'stopped', null);
console.log('states', JSON.stringify(db.prepare(`SELECT msgid, state, suggestion, msgstr FROM translation_units WHERE project_id = ? AND ordinal < 10`).all(p)));
db.close();

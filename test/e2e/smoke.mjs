// Browser smoke test: drives the built panel in headless Chrome against a
// server on a throwaway database. No AI CLI is spawned and nothing outside
// 127.0.0.1 is contacted (an external request is reported as a problem).
//
//   pnpm run smoke          (needs google-chrome; set CHROME_BIN to override,
//                            SMOKE_SHOTS=<dir> to keep screenshots)
//
// Buttons that reach translate.wordpress.org or an AI tool (scan, sync, verify,
// publish, AI translate) are checked for presence only, never clicked.
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { launch } from './cdp.mjs';

const root = new URL('../..', import.meta.url).pathname;
const dir = mkdtempSync(join(tmpdir(), 'wpt-smoke-'));
const port = Number(process.env.SMOKE_PORT ?? 4199);
const BASE = `http://127.0.0.1:${port}`;
const node = (args, extra = {}) => ['--experimental-strip-types', '--no-warnings', ...args];
const seeded = spawnSync(process.execPath, node([join(root, 'test/e2e/seed.ts'), join(dir, 'db.sqlite')]), { cwd: root, encoding: 'utf8' });
if (seeded.status !== 0) { console.error(seeded.stderr); process.exit(1); }
const server = spawn(process.execPath, node(['src/cli/serve.ts']), { cwd: root, env: { ...process.env, WPT_DB: join(dir, 'db.sqlite'), WPT_PORT: String(port) }, stdio: 'ignore' });
for (let i = 0; i < 50; i += 1) { try { await fetch(BASE + '/api/app-status'); break; } catch { await new Promise((r) => setTimeout(r, 200)); } }

const b = await launch(dir, 9300 + Math.floor(Math.random() * 300));
let pass = 0; const fails = [];
const finish = (code) => { b.close(); server.kill(); rmSync(dir, { recursive: true, force: true }); process.exit(code); };
process.on('uncaughtException', (e) => { console.log('CRASH', e.message); finish(1); });
process.on('unhandledRejection', (e) => { console.log('CRASH', e?.message ?? e); finish(1); });

const api = async (p) => (await fetch(BASE + p)).json();
const check = (name, ok, extra = '') => { if (ok) pass += 1; else fails.push(`${name} ${extra}`); console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ' → ' + extra}`); };
const click = async (name, text, sel) => { const r = await b.click(text, sel); check(name, r === 'ok', r); await b.sleep(300); };
const nav = async (label) => { await b.click(label, '.nav-item'); await b.sleep(700); };
// Data rows only: an empty-state row is a single cell spanning the table.
const rows = () => b.ev(`[...document.querySelectorAll('tbody tr')].filter(__vis).filter((r) => r.querySelectorAll('td').length > 2).length`);
const has = async (name, ...texts) => { const t = await b.ev('document.body.innerText'); for (const x of texts) check(`${name}: shows "${x}"`, t.includes(x)); };
const SEARCH = 'input[placeholder*="ara"]';
const search = async (value, how = 'button') => {
  await b.type(SEARCH, value);
  if (how === 'enter') await b.ev(`(() => { const el = [...document.querySelectorAll('${SEARCH}')].filter(__vis)[0]; for (const t of ['keydown','keyup']) el.dispatchEvent(new KeyboardEvent(t, {key:'Enter', bubbles:true})); })()`);
  else await b.click('Ara', 'button');
  await b.sleep(700);
};
const pick = (optionText) => b.ev(`(() => { const s = [...document.querySelectorAll('select')].filter(__vis).find((s) => [...s.options].some((o) => o.text.trim() === ${JSON.stringify(optionText)})); if (!s) return 'NOT FOUND: ${optionText}'; s.value = [...s.options].find((o) => o.text.trim() === ${JSON.stringify(optionText)}).value; s.dispatchEvent(new Event('change', {bubbles:true})); return 'ok'; })()`);
const rowButton = (rowText, buttonText) => b.ev(`(() => { const r = [...document.querySelectorAll('tbody tr')].filter(__vis).find((r) => r.innerText.includes(${JSON.stringify(rowText)})); if (!r) return 'ROW NOT FOUND'; const x = [...r.querySelectorAll('button')].find((x) => __txt(x).includes(${JSON.stringify(buttonText)})); if (!x) return 'BUTTON NOT FOUND'; if (x.disabled) return 'DISABLED'; x.click(); return 'ok'; })()`);
const rowClick = (rowText) => b.ev(`(() => { const r = [...document.querySelectorAll('tbody tr')].filter(__vis).find((r) => r.innerText.includes(${JSON.stringify(rowText)})); if (!r) return 'ROW NOT FOUND'; (r.querySelector('td:nth-child(3)') ?? r).click(); return 'ok'; })()`);
const tick = (labelPart) => b.ev(`(() => { const c = [...document.querySelectorAll('input[type=checkbox]')].filter(__vis).find((c) => ((c.getAttribute('aria-label') || '') + ' ' + (c.closest('label')?.innerText || '')).includes(${JSON.stringify(labelPart)})); if (!c) return 'NOT FOUND'; c.click(); return 'ok'; })()`);

// The resume confirmation is read and declined: nothing is started.
const declinedResume = async (screen) => {
  await b.ev(`window.__keep = window.confirm; window.confirm = (t) => { window.__dialogs.push(t); return false; }; window.__dialogs.splice(0); document.querySelectorAll('[data-testid="resume"]').forEach((x) => __vis(x) && x.click())`);
  await b.sleep(300);
  const [text = ''] = await b.dialogs();
  await b.ev(`window.confirm = window.__keep`);
  return text;
};
// The progress table scrolls inside its card instead of being cut off.
const narrow = async (screen) => {
  await b.send('Emulation.setDeviceMetricsOverride', { width: 960, height: 1000, deviceScaleFactor: 1, mobile: false });
  await b.sleep(500);
  const m = await b.ev(`(() => { const card = [...document.querySelectorAll('[data-testid="pipeline"]')].filter(__vis)[0]; const wrap = card.querySelector('table').parentElement; wrap.scrollLeft = wrap.scrollWidth; const c = card.getBoundingClientRect(); const last = card.querySelector('thead th:last-child').getBoundingClientRect(); return { cardRight: c.right, width: innerWidth, lastRight: last.right, scroll: getComputedStyle(wrap).overflowX }; })()`);
  check(`${screen}: at 960 px the last column can be scrolled into view`, m.scroll === 'auto' && m.cardRight <= m.width && m.lastRight <= m.cardRight + 1, JSON.stringify(m));
  if (process.env.SMOKE_SHOTS) {
    await b.ev(`[...document.querySelectorAll('[data-testid="pipeline"]')].filter(__vis)[0].scrollIntoView()`);
    await b.shot(join(process.env.SMOKE_SHOTS, `${screen}-960.png`));
  }
  await b.send('Emulation.clearDeviceMetricsOverride');
  await b.sleep(300);
};

const pid = (await api('/api/projects')).find((p) => p.name === 'Demo Eklenti').id;
const units = (view) => api(`/api/projects/${pid}/units?view=${view}&limit=500`);
const unit = async (msgid) => (await units('all')).rows.find((u) => u.msgid === msgid);
const glossary = (qs) => api(`/api/glossary?${qs}`);

await b.goto(BASE + '/');

// ───────── Çeviri İnceleme
await nav('Çeviri İnceleme');
await has('review', 'Bekleyen', 'Fuzzy', 'Çevrilmiş', 'Çevrilmemiş', 'Tümü', 'PO İndir', "wp.org'a Gönder", 'Bul & Değiştir', 'Yenile', 'Görünmez karakterler');
await click('review: Bekleyen tab', 'Bekleyen', 'button'); check('review: Bekleyen lists the waiting rows', (await rows()) === 1, String(await rows())); // `Search...` is the term itself, `post` has two translations
await click('review: Fuzzy tab', 'Fuzzy', 'button'); check('review: Fuzzy lists the fuzzy row', (await rows()) === 1, String(await rows()));
await click('review: Tümü tab', 'Tümü', 'button');
await search('install', 'enter'); check('review: "install" finds the source "Install"', (await rows()) === 1, String(await rows()));
await click('review: search survives a tab change', 'Çevrilmiş', 'button'); check('review: search re-applied on the new tab', (await rows()) === 1, String(await rows()));
await search('', 'enter');
await click('review: Çevrilmemiş tab', 'Çevrilmemiş', 'button');
check('review: open a row', (await rowClick('Nothing here')) === 'ok'); await b.sleep(500);
await click('review: Kopyala', 'Kopyala', 'button');
check('review: Kopyala copies the source', (await b.ev(`document.querySelector('textarea').value`)) === 'Nothing here');
await b.type('textarea', 'Burada bir şey yok');
await click('review: Kaydet', 'Kaydet', 'button'); await b.sleep(500);
check('review: Kaydet → waiting', (await unit('Nothing here')).state === 'review');
await click('review: back to Bekleyen', 'Bekleyen', 'button');
await rowClick('Nothing here'); await b.sleep(500);
await click('review: Kaydet & Onayla', 'Kaydet & Onayla', 'button'); await b.sleep(600);
check('review: Kaydet & Onayla → approved', (await unit('Nothing here')).state === 'ok');
await click('review: Çevrilmiş tab', 'Çevrilmiş', 'button');
check('review: row "Sözlüğe ekle"', (await rowButton('Nothing here', 'Sözlüğe ekle')) === 'ok'); await b.sleep(700);
check('review: row added to Sözlük with provenance "project"', (await glossary('kind=term&q=Nothing+here&provenance=project')).total === 1);
check('review: row "Temizle"', (await rowButton('Nothing here', 'Temizle')) === 'ok'); await b.sleep(700);
check('review: Temizle → untranslated', (await unit('Nothing here')).state === 'untranslated');
await rowClick('Hello %s'); await b.sleep(400);
await click('review: Reddet', 'Reddet', 'button'); await b.sleep(700);
check('review: Reddet → untranslated', (await unit('Hello %s')).state === 'untranslated', (await unit('Hello %s')).state);
await tick('Sayfadaki tümünü seç'); await pick('Onayı kaldır');
await click('review: bulk Onayı kaldır', 'Uygula', 'button'); await b.sleep(900);
check('review: bulk un-approve empties Çevrilmiş', (await units('translated')).total === 0, String((await units('translated')).total));
await click('review: Bekleyen again', 'Bekleyen', 'button');
await tick('Sayfadaki tümünü seç'); await pick('Onayla');
await click('review: bulk Onayla', 'Uygula', 'button'); await b.sleep(900);
check('review: bulk approve fills Çevrilmiş', (await units('translated')).total >= 4, String((await units('translated')).total));
await click('review: Çevrilmemiş for fill', 'Çevrilmemiş', 'button');
check('review: whole-filter select is offered when there are more pages', (await b.ev('document.body.innerText')).includes('Filtredeki'));
await click('review: PO İndir', 'PO İndir', 'button'); await b.sleep(1500);
check('review: screen released after PO download', await b.ev(`![...document.querySelectorAll('.freeze-overlay, [data-testid="freeze-overlay"]')].some(__vis)`));
await click('review: open Bul & Değiştir', 'Bul & Değiştir', 'button');
check('review: in-project replace is the multi-replace component pinned to the project', await b.ev(`!!document.querySelector('[data-testid="project-replace"]') && document.querySelector('[data-testid="project-replace"]').innerText.includes('Demo Eklenti')`));
if (process.env.SMOKE_SHOTS) await b.shot(join(process.env.SMOKE_SHOTS, 'review.png'));
await click('review: close Bul & Değiştir', 'Bul & Değiştir', 'button');

// ───────── Toplu Bul & Değiştir
await nav('Toplu Bul & Değiştir');
await b.type('input[type=text]', 'Kur', 1); await b.type('input[type=text]', 'Yükle', 2);
await click('replace: Bul & Önizle', 'Bul & Önizle', 'button'); await b.sleep(900);
check('replace: preview lists the match in both projects', (await rows()) === 2, String(await rows()));
await click('replace: Tümünü Değiştir', 'Tümünü Değiştir', 'button'); await b.sleep(2500);
const replaced = (await units('all')).rows.find((u) => u.msgid === 'Install');
check('replace: text replaced and row back in review', replaced.msgstr === 'Yükle' && replaced.state === 'review', JSON.stringify([replaced.msgstr, replaced.state]));

// ───────── Terim Bankası
await nav('Terim Bankası');
await has('termbank', 'Terim Bankası', 'Çelişkili', 'Harf duyarlı', 'Sözlüğe Ekle', 'Yok say', 'Detay');
const ignoredBefore = (await glossary('kind=memory&ignored=1')).total;
check('termbank: row "Yok say"', (await rowButton('Save changes', 'Yok say')) === 'ok'); await b.sleep(700);
check('termbank: row is ignored', (await glossary('kind=memory&ignored=1')).total === ignoredBefore + 1);
check('termbank: row "Etkinleştir"', (await rowButton('Save changes', 'Etkinleştir')) === 'ok'); await b.sleep(700);
check('termbank: row is active again', (await glossary('kind=memory&ignored=1')).total === ignoredBefore);
await tick('Çelişkili'); await b.click('Ara', 'button'); await b.sleep(700);
check('termbank: Çelişkili lists the conflicting pair', (await rows()) === 2, String(await rows()));
await tick('Çelişkili');
await search('ırmak'); check('termbank: "ırmak" finds "Irmak"', (await rows()) === 1, String(await rows()));
await search('irmak'); check('termbank: "irmak" does not find "Irmak"', (await rows()) === 0, String(await rows()));
await search('Term 5');
check('termbank: row Detay', (await rowButton('Term 5', 'Detay')) === 'ok'); await b.sleep(600);
check('termbank detail: lists the trusted projects holding the entry', (await b.ev(`document.body.innerText.toLocaleLowerCase('tr')`)).includes('bu kaydı içeren güvenilir projeler (1)'));
if (process.env.SMOKE_SHOTS) await b.shot(join(process.env.SMOKE_SHOTS, 'termbank-detail.png'));
const termsBefore = (await glossary('kind=term')).total;
check('termbank: row "Sözlüğe Ekle"', (await rowButton('Term 5', 'Sözlüğe Ekle')) === 'ok'); await b.sleep(900);
check('termbank: copy lands in Sözlük with provenance "termbank"', (await glossary('kind=term&provenance=termbank')).total >= 1 && (await glossary('kind=term')).total > termsBefore, `${termsBefore}→${(await glossary('kind=term')).total} ${JSON.stringify(await b.dialogs())}`);
await search('');
check('termbank: pager shows more than one page', (await b.ev('document.body.innerText')).includes('1 / 2'));

// ───────── Sözlük
await nav('Sözlük');
await has('sozluk', 'Sözlük', 'Menşe', 'Yeni Kayıt Ekle', 'Detay');
await pick('Elle eklendi'); await b.click('Ara', 'button'); await b.sleep(700);
check('sozluk: provenance filter narrows the list', (await rows()) >= 1 && !(await b.ev('document.querySelector("tbody").innerText')).includes('yazı'), String(await rows()));
await pick('Menşe: Tümü'); await b.click('Ara', 'button'); await b.sleep(600);
await click('sozluk: Yeni Kayıt Ekle', '+ Yeni Kayıt Ekle', 'button');
if (process.env.SMOKE_SHOTS) await b.shot(join(process.env.SMOKE_SHOTS, 'sozluk-add.png'));

// ───────── AI Hafızası
await nav('AI Hafızası');
await has('aimem', 'Çeviriler', 'Değerlendirmeler', 'Tümünü Sil', 'opencode', 'codex', 'Araç', 'Model', 'Karar', 'Başlangıç', 'Bitiş');
await click('aimem: Çeviriler tab', 'Çeviriler', 'button'); check('aimem: translations listed apart', (await rows()) === 2, String(await rows()));
await click('aimem: Değerlendirmeler tab', 'Değerlendirmeler', 'button'); check('aimem: judgements listed apart', (await rows()) === 1, String(await rows()));
await click('aimem: Tümü tab', 'Tümü', 'button');
await pick('Yalnızca yanıt');
await search('insan'); check('aimem: "insan" finds the answer "İnsan"', (await rows()) === 1, String(await rows()));
await search('ınsan'); check('aimem: "ınsan" does not find "İnsan"', (await rows()) === 0, String(await rows()));
await pick('Yalnızca kaynak');
await search('insan'); check('aimem: source-only search ignores answers', (await rows()) === 0, String(await rows()));
await search('');
check('aimem: row Sil', (await rowButton('Hello world', 'Sil')) === 'ok'); await b.sleep(700);
check('aimem: row deleted', (await api('/api/memory?limit=1')).total === 2, JSON.stringify(await b.dialogs()));
await click('aimem: Tümünü Sil', 'Tümünü Sil', 'button'); await b.sleep(800);
check('aimem: everything deleted after the confirm', (await api('/api/memory?limit=1')).total === 0, JSON.stringify(await b.dialogs()));

// ───────── Güvenilir Projeler
await nav('Güvenilir Projeler');
await has('sources', 'Tümünü Güncelle', "Terim Bankası'nı Eşitle", 'Güvenilir Proje Ekle', 'WooCommerce', 'TAMAMLANMA', 'FUZZY', 'BEKLEYEN', 'SON GÜNCELLEME');
check('sources: URL under the name is a wp.org link', await b.ev(`[...document.querySelectorAll('tbody a')].some((a) => a.href.startsWith('https://translate.wordpress.org/projects/wp-plugins/woocommerce'))`));
await b.type(SEARCH, 'woocommerce/stable'); await b.sleep(500); check('sources: search by URL keeps the row', (await rows()) === 1, String(await rows()));
await b.type(SEARCH, 'zzz'); await b.sleep(500); check('sources: search filters rows out', (await b.ev(`[...document.querySelectorAll('tbody tr')].filter(__vis).filter((r) => r.innerText.includes('WooCommerce')).length`)) === 0);
await b.type(SEARCH, '');

// ───────── Etiketler & Üslup
await nav('Etiketler & Üslup');
await has('tags', 'Etiketleri Birleştir', 'Yeni Etiket Ekle', 'Rehberi Kaydet');
await click('tags: open add dialog', '+ Yeni Etiket Ekle', 'button');
await b.ev(`(() => { const d = [...document.querySelectorAll('input[type=text], input:not([type])')].filter(__vis).pop(); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(d, 'deneme-etiket'); d.dispatchEvent(new Event('input', {bubbles:true})); })()`); await b.sleep(300);
await click('tags: Etiketi Ekle', 'Etiketi Ekle', 'button'); await b.sleep(700);
check('tags: tag created', (await api('/api/tags')).some((t) => t.name === 'deneme-etiket'), JSON.stringify(await b.dialogs()));
await click('tags: open merge dialog', 'Etiketleri Birleştir', 'button');
if (process.env.SMOKE_SHOTS) await b.shot(join(process.env.SMOKE_SHOTS, 'tags-merge.png'));
await has('tags merge', 'deneme-etiket');

// ───────── Screens whose actions leave the machine: presence only
await nav('Kuyruk Tarayıcısı');
await has('queue', 'Eklentiler', 'Temalar', 'Kalıplar', 'Uygun bulunanları onayla', 'Uygun bulunmayanları reddet', 'Tümünü değerlendir', 'Kuyrukları Önizle');
await has('queue audit', 'yanlış anlam');
check('queue audit: basis names both stores', (await b.ev(`[...document.querySelectorAll('tbody')].filter(__vis).find((t) => !t.closest('[data-testid="pipeline"]')).innerText.toLocaleLowerCase('tr')`)).includes('sözlük / terim bankası'));
await has('queue progress', 'İşlemdeki Projeler', 'Kaldığı yerden devam et (1 proje)', 'Kuyrukta Kalan');
// The stored run's tool is not the first one in the picker.
const codex = (await api('/api/settings/ai')).agents.find((a) => a.id === 'codex');
check('queue resume: the stored tool is preselected', (await b.ev(`[...document.querySelectorAll('[data-testid="engine-select"]')].filter(__vis)[0].value`)) === 'codex');
const asked = await declinedResume('queue');
for (const line of ['Uygun bulunanları onayla: AÇIK', 'Uygun bulunmayanları reddet: kapalı', 'Uygun bulunmayanları önerilerle güncelle: AÇIK', 'Kullanılacak araç: ']) check(`queue resume confirmation: "${line}"`, asked.includes(line), asked);
// The tool's configured model, which the server runs ahead of the stored one.
const codexRuns = `Kullanılacak araç: ${codex.name} / ${codex.model.trim() || codex.defaultModel.trim() || 'stored-model'}`;
check('queue resume confirmation names the tool and model that run', asked.includes(codexRuns), `${codexRuns} <> ${asked}`);
await narrow('queue');
await nav('Proje Tamamlayıcı');
await has('complete', 'Eklentiler', 'Temalar', 'Popüler 500 eklenti', 'Popüler 500 tema', 'Projeleri Getir', 'Tümünü tamamla', 'Canlı İşlem Akışı');
await has('complete progress', 'İşlemdeki Projeler', 'Kaldığı yerden devam et (1 proje)', 'Yarım Kalan');
check('complete progress: resume button is present', await b.ev(`!!document.querySelector('[data-testid="resume"]')`));
check('complete progress: a row expands to its sub-projects', (await b.ev(`(() => { const t = [...document.querySelectorAll('[data-testid="pipeline-toggle"]')].filter(__vis)[0]; if (!t) return 'NOT FOUND'; t.click(); return 'ok'; })()`)) === 'ok'); await b.sleep(300);
await has('complete progress sub-projects', 'Güncel: 6', 'Çevrilmemiş: 3');
await has('complete progress percent and pager', '%60', '1 proje');
check('complete resume confirmation names the tool', (await declinedResume('complete')).includes('Kullanılacak araç: '));
await narrow('complete');
await nav('Proje Ekle'); await has('add', 'Projeyi İçe Aktar', 'woocommerce', 'wordpress');
await nav('Sistem Günlüğü'); await has('logs', 'örnek kayıt', 'örnek hata', '90 gün');
await click('logs: Hatalar filter', 'Hatalar', 'button'); await b.sleep(600); check('logs: level filter keeps only errors', (await rows()) === 1, String(await rows()));
await nav('Genel Ayarlar (AI)');
await has('settings', 'Çerezi Kaydet', 'Oturumu Doğrula', 'AI Ayarlarını Kaydet', 'Markaları Kaydet', 'Her zaman korunanlar: WordPress', '--output-format', 'opencode');
if (process.env.SMOKE_SHOTS) await b.shot(join(process.env.SMOKE_SHOTS, 'settings.png'));

console.log(`\n${pass} passed, ${fails.length} failed`);
if (fails.length) console.log('FAILED:\n  ' + fails.join('\n  '));
if (b.problems.length) console.log('BROWSER PROBLEMS:\n  ' + b.problems.join('\n  '));
finish(fails.length || b.problems.length ? 1 : 0);

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { variantKeyOf } from '../src/ai/translationMemory.ts';
import { LOWER_TERMS_SQL } from '../src/db/migrations.ts';
import { openDb } from '../src/db/open.ts';
import { bareEdges, sentenceStart, sourceHash } from '../src/glossary/key.ts';
import { applyGlossary } from '../src/glossary/match.ts';
import { storedTerm, termTranslation } from '../src/glossary/termCase.ts';
import { judgeLocally } from '../src/judge/verdict.ts';
import { importProject } from '../src/project/import.ts';
import type { Catalogue, TranslationUnit } from '../src/po/types.ts';
import { getBrandNames, saveBrandNames } from '../src/server/brandNames.ts';

/** [source, translation as written, as stored, as used] */
const TERMS: [string, string, string, string][] = [
  ['External Services', 'Harici Servisler', 'harici servisler', 'Harici servisler'],
  ['WordPress plugins', 'WordPress Eklentileri', 'WordPress eklentileri', 'WordPress eklentileri'],
  ['Download from GitHub', "GitHub'dan indir", "GitHub'dan indir", "GitHub'dan indir"],
  ['Connect Google Account', 'Hesabı Google İle Bağla', 'hesabı Google ile bağla', 'Hesabı Google ile bağla'],
  ['Go', 'Git', 'git', 'Git'],
  ['API Key', 'API Anahtarı', 'API anahtarı', 'API anahtarı'],
  ['url', 'URL', 'URL', 'URL'],
  ['PM', 'ÖS', 'ÖS', 'ÖS'],
  ['HRS', 'SAAT', 'saat', 'Saat'],
  ['Grid', 'Izgara', 'ızgara', 'Izgara'],
  ['Links', 'İç Bağlantılar', 'iç bağlantılar', 'İç bağlantılar'],
  ['Turkish Language', 'Türkçe Dili', 'Türkçe dili', 'Türkçe dili'],
  ['Heading 1 (H1)', 'Başlık 1 (H1)', 'başlık 1 (H1)', 'Başlık 1 (H1)'],
  ['F j, Y', 'j F Y', 'j F Y', 'j F Y'],
  ['bbPress', 'bbPress', 'bbPress', 'bbPress'],
  ['%s Comment', '%s Yorum', '%s yorum', '%s yorum'],
  ['<strong>Bug Fixes</strong>', '<strong>Hata Düzeltmeleri</strong>', '<strong>hata düzeltmeleri</strong>', '<strong>Hata düzeltmeleri</strong>'],
  ['<strong>Error</strong>: Invalid address.', '<strong>Hata</strong>: Geçersiz adres.', '<strong>hata</strong>: geçersiz adres.', '<strong>Hata</strong>: Geçersiz adres.'],
  ['Ready? <a href="%1$s">Start here</a>.', 'Hazır mısınız? <a href="%1$s">Buradan başlayın</a>.', 'hazır mısınız? <a href="%1$s">buradan başlayın</a>.', 'Hazır mısınız? <a href="%1$s">Buradan başlayın</a>.'],
  ['3rd party', '3. Taraf', '3. taraf', '3. taraf'],
  ['On the 1st day', 'Ayın 1. günü', 'ayın 1. günü', 'Ayın 1. günü'],
  ['Step %d. of', '%d. Adım', '%d. adım', '%d. adım'],
  ['Wordpress Plugins', 'Wordpress Eklentileri', 'WordPress eklentileri', 'WordPress eklentileri'],
  ['eCommerce', 'E-Ticaret', 'e-ticaret', 'E-ticaret'],
  ['Import', 'Import', 'Import', 'Import'],
  ['Tags, etc. here', 'Etiket vb. burada', 'etiket vb. burada', 'Etiket vb. burada'],
];

describe('the stored form of a Sözlük term', () => {
  it.each(TERMS)('%s → %s', (source, written, stored, used) => {
    const { core, trail } = bareEdges(stored);
    const bare = bareEdges(source).trail === '' ? stored : core;
    expect(termTranslation(source, written)).toBe(bare);
    expect(termTranslation(bareEdges(source).core.toLowerCase(), bare)).toBe(bare);
    expect(bare + (bare === stored ? '' : trail)).toBe(stored);
    expect(sentenceStart(source, stored)).toBe(used);
  });

  it('keeps what the owner types for a name this app does not know', () => {
    const db = openDb(':memory:');
    expect(storedTerm(db, { source: 'Acmeify', translation: 'Acmeify' }, true)).toMatchObject({ source: 'acmeify', translation: 'Acmeify' });
    expect(storedTerm(db, { source: 'Acme Shop settings', translation: 'Acme Shop Ayarları' }, true).translation).toBe('acme Shop ayarları');
    expect(storedTerm(db, { source: 'Acmeify', translation: 'Acmeify' })).toMatchObject({ translation: 'acmeify' });
  });
});

describe('the brand list', () => {
  const rows = (db: ReturnType<typeof openDb>): unknown[] =>
    db.prepare(`SELECT translation FROM glossary_entries WHERE pos IS NOT NULL ORDER BY id`).pluck().all();
  const open = () => {
    const db = openDb(':memory:');
    const add = (source: string, translation: string): void => {
      const term = storedTerm(db, { source, translation });
      db.prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin)
         VALUES (?, ?, (SELECT min(id) FROM tags), ?, 'noun', 'owner')`,
      ).run(term.hash, term.source, term.translation);
    };
    return { db, add };
  };

  it('keeps a listed name on every path and puts it right in the rows already stored', () => {
    const { db, add } = open();
    add('Rank Math settings', 'Rank Math Ayarları');
    add('Math rank', 'Matematik sırası');
    add('Visit <a href="https://rank math">Rank Math</a>', '<a href="https://rank math">Rank Math</a> sitesi');
    expect(rows(db)[0]).toBe('rank math ayarları');

    const names = [...getBrandNames(db).names, ' Rank  Math ', ''];
    expect(saveBrandNames(db, names)).toMatchObject({ respelled: 2 });
    expect(rows(db)).toEqual([
      'Rank Math ayarları',
      'matematik sırası',
      '<a href="https://rank math">Rank Math</a> sitesi',
    ]);
    expect(storedTerm(db, { source: 'RANK MATH', translation: 'Rank math' }).translation).toBe('Rank Math');
    expect(saveBrandNames(db, names).respelled).toBe(0);
  });

  it('never turns a Turkish word into a name the source does not have', () => {
    const { db, add } = open();
    add('Go', 'Git');
    saveBrandNames(db, []);
    expect(saveBrandNames(db, ['Git']).respelled).toBe(0);
    expect(rows(db)).toEqual(['git']);
    expect(storedTerm(db, { source: 'Git branch', translation: 'Git Dalı' }).translation).toBe('Git dalı');
  });

  it('keeps a shorter name inside a longer one the source lacks, and reads every i alike', () => {
    const { db, add } = open();
    add('iyzico settings', 'iyzico ayarları');
    expect(saveBrandNames(db, ['Yoast SEO', 'Google Pay', 'İyzico']).respelled).toBe(1);
    expect(rows(db)).toEqual(['İyzico ayarları']);
    expect(storedTerm(db, { source: 'SEO by Yoast', translation: 'Yoast SEO tarafından' }).translation).toBe('Yoast SEO tarafından');
    expect(storedTerm(db, { source: 'Pay with Google', translation: 'Google Pay ile öde' }).translation).toBe('Google pay ile öde');
    expect(storedTerm(db, { source: 'Iyzico gateway', translation: 'İyzico Geçidi' }).translation).toBe('İyzico geçidi');
  });

  it('may be empty; the built-in brands stay', () => {
    const { db } = open();
    saveBrandNames(db, []);
    expect(getBrandNames(db).names).toEqual([]);
    expect(storedTerm(db, { source: 'Slack and Google', translation: 'Slack ve Google' }).translation).toBe('slack ve Google');
  });
});

describe('migrations 31 and 32', () => {
  it.each([
    ['a Sözlük already in lowercase', true, 'Acme Hunt ayarları'],
    ['any other', false, 'acme hunt ayarları'],
  ])('names no list holds: %s', (_name, marked, expected) => {
    const path = join(dir, 'names.sqlite');
    const before = openDb(path);
    before
      .prepare(
        `INSERT INTO glossary_entries (source_hash, source_text, tag_id, translation, pos, origin)
         VALUES ('h', 'acme hunt settings:', (SELECT min(id) FROM tags), 'Acme Hunt ayarları:', 'noun', 'owner')`,
      )
      .run();
    if (marked) before.prepare(`INSERT INTO app_settings (key, value) VALUES ('sozluk_lowercase', '1')`).run();
    before.pragma('user_version = 30');
    before.close();
    const db = openDb(path);
    expect(db.prepare(`SELECT source_text, translation FROM glossary_entries WHERE pos IS NOT NULL`).raw().get()).toEqual([
      'acme hunt settings',
      expected,
    ]);
    db.close();
  });

  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wpt-m31-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('lowers Sözlük, leaves one row per source and translation, and every spelling still finds it', () => {
    const path = join(dir, 'db.sqlite');
    const before = openDb(path);
    before.exec(`DROP INDEX idx_glossary_term_key;
      CREATE UNIQUE INDEX idx_glossary_term_key ON glossary_entries (source_hash, pos, translation) WHERE pos IS NOT NULL;`);
    const tag = before.prepare(`SELECT id FROM tags LIMIT 1`).pluck().get();
    const add = (source: string, translation: string, pos: string | null = 'noun', plural: [string, string] | null = null, note: string | null = null): number =>
      Number(
        before
          .prepare(
            `INSERT INTO glossary_entries (source_hash, source_text, source_plural, tag_id, translation, translation_plural, pos, note, origin)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'owner')`,
          )
          .run(sourceHash(source, plural?.[0]), source, plural?.[0] ?? null, tag, translation, plural?.[1] ?? null, pos, note).lastInsertRowid,
      );
    const dropped = add('topic', 'konu', 'noun', null, 'bir');
    add('Topic', 'Konu', 'verb', ['Topics', 'Konular'], 'iki');
    add('wordpress.org', 'wordpress.org');
    add('WordPress.org', 'WordPress.org');
    add('%d Item', '%d öge');
    add('%d item', '%d ürün');
    add('API Key ', 'API Anahtarı');
    add('Api Key', 'Api Anahtarı');
    add('Topic', 'Konu', null);
    const marked = add('Topic:', 'Konu:', 'noun', null, 'üç');
    add('Topic...', 'Başlık...');
    const project = importProject(
      before,
      { family: 'plugin', projectPath: 'p', translateUrl: 'u' },
      { headers: {}, units: ['TOPIC', 'Topic', 'topic:'].map((msgid, ordinal) => ({ ordinal, msgid }) as TranslationUnit) } as Catalogue,
    );
    before.prepare(`UPDATE translation_units SET glossary_entry_id = ? WHERE msgid = 'TOPIC'`).run(dropped);
    before.prepare(`UPDATE translation_units SET glossary_entry_id = ? WHERE msgid = 'topic:'`).run(marked);
    const remember = before.prepare(
      `INSERT INTO ai_memory (kind, key_hash, rules_hash, source_text, question, answer, variant_hash) VALUES ('translation', ?, 'r', ?, '{"context":"menu"}', '{}', 'old')`,
    );
    for (const source of ['Save ;', 'Save']) remember.run(source, source);
    before.pragma('user_version = 30');
    before.close();

    const db = openDb(path);
    const rows = (): unknown[] =>
      db
        .prepare(`SELECT source_text, source_plural, translation, translation_plural, note FROM glossary_entries WHERE pos IS NOT NULL ORDER BY id`)
        .raw()
        .all();
    const expected = [
      ['topic', 'topics', 'konu', 'konular', 'bir\niki\nüç'],
      ['wordpress.org', null, 'WordPress.org', null, null],
      ['%d item', null, '%d öge', null, null],
      ['%d item', null, '%d ürün', null, null],
      ['api key', null, 'API anahtarı', null, null],
      ['topic', null, 'başlık', null, null],
    ];
    expect(rows()).toEqual(expected);
    expect(db.prepare(`SELECT source_text, translation FROM glossary_entries WHERE pos IS NULL`).raw().all()).toEqual([['Topic', 'Konu']]);
    expect(db.prepare(`SELECT source_hash FROM glossary_entries WHERE source_text = 'topic' AND translation = 'konu'`).pluck().get()).toBe(sourceHash('topic', 'topics'));
    const kept = db.prepare(`SELECT id FROM glossary_entries WHERE source_text = 'topic' AND translation = 'konu'`).pluck().get();
    expect(db.prepare(`SELECT glossary_entry_id FROM translation_units WHERE msgid = 'TOPIC'`).pluck().get()).toBe(kept);
    expect(db.prepare(`SELECT glossary_entry_id FROM translation_units WHERE msgid = 'topic:'`).pluck().get()).toBe(kept);

    expect(db.prepare(`SELECT variant_hash FROM ai_memory WHERE source_text = 'Save ;'`).pluck().get()).toBe(variantKeyOf({ i: 0, s: 'save', c: 'menu' }));

    db.exec(LOWER_TERMS_SQL);
    expect(rows()).toEqual(expected);

    db.prepare(`DELETE FROM glossary_entries WHERE translation = 'başlık'`).run();
    applyGlossary(db, project, { from: 'sozluk' });
    expect(db.prepare(`SELECT msgid, msgstr FROM translation_units ORDER BY ordinal`).raw().all()).toEqual([
      ['TOPIC', 'Konu'],
      ['Topic', 'Konu'],
      ['topic:', 'Konu:'],
    ]);
    for (const source of ['TOPIC', 'Topic', 'topic']) {
      expect(judgeLocally(db, { id: 1, source, translation: 'Konu' })).toMatchObject({ verdict: 'exact', basis: 'glossary' });
    }
    expect(db.pragma('integrity_check', { simple: true })).toBe('ok');
    db.close();
  });
});

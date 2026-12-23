import { describe, expect, it } from 'vitest';
import { checkTranslation, checkWarnings, type CheckRule } from '../src/quality/check.ts';
import type { TranslationUnit } from '../src/po/types.ts';

const unit = (u: Partial<TranslationUnit>): TranslationUnit =>
  ({ ordinal: 0, msgid: '', ...u }) as TranslationUnit;

const rules = (u: Partial<TranslationUnit>): CheckRule[] =>
  checkTranslation(unit(u)).map((f) => f.rule);

describe('quality checks', () => {
  it('passes a clean translation', () => {
    expect(rules({ msgid: 'Add to cart', msgstr: 'Sepete ekle' })).toEqual([]);
  });

  it('finds nothing to say about a string with no technical structure', () => {
    // Most of a project looks like this, and the checks are silent there by
    // design — review of those strings is semantic, not mechanical.
    expect(rules({ msgid: 'Overlay position', msgstr: 'Yer paylaşımı konumu' })).toEqual([]);
  });

  it('catches a dropped placeholder', () => {
    const failures = checkTranslation(
      unit({ msgid: 'Showing %1$s of %2$s', msgstr: '%1$s gösteriliyor' }),
    );
    expect(failures.map((f) => f.rule)).toEqual(['printf-placeholders']);
    expect(failures[0]!.message).toContain('%2$s');
  });

  it('catches an invented placeholder', () => {
    expect(rules({ msgid: 'Could not install.', msgstr: '%s kurulamadı.' })).toEqual([
      'printf-placeholders',
    ]);
  });

  it('catches a placeholder used the wrong number of times', () => {
    const failures = checkTranslation(unit({ msgid: 'Copy %s', msgstr: '%s %s kopyala' }));
    // The second %s is an argument the source never had.
    expect(failures.map((f) => f.rule)).toEqual(['printf-placeholders']);
    expect(failures[0]!.message).toContain('%2$s');
  });

  it('accepts reordered positional placeholders', () => {
    // Turkish word order routinely moves these, which is the whole point of %1$s.
    expect(rules({ msgid: '%1$s in %2$s', msgstr: '%2$s içinde %1$s' })).toEqual([]);
    expect(rules({ msgid: 'Select %s of %s', msgstr: '%2$s içinden %1$s ögesini seçin' })).toEqual([]);
    expect(rules({ msgid: 'One Reply to %2$s', msgstr: '%2$s için bir yanıt' })).toEqual([]);
    expect(
      rules({
        msgid: 'One Reply to %2$s',
        msgidPlural: '%1$s Replies to %2$s',
        msgstr: '%2$s için bir yanıt',
        msgstrPlural: '%2$s için %1$s yanıt',
      }),
    ).toEqual([]);
  });

  it('accepts a literal %%', () => {
    expect(rules({ msgid: '50%% off', msgstr: '%%50 indirim' })).toEqual([]);
  });

  it('understands the iOS object placeholder', () => {
    // The iOS catalogues are full of these; a pattern without %@ calls them clean.
    expect(rules({ msgid: 'Posted to %@', msgstr: 'Gönderildi' })).toEqual([
      'printf-placeholders',
    ]);
    expect(rules({ msgid: 'Posted to %@', msgstr: '%@ hedefine gönderildi' })).toEqual([]);
  });

  it('understands positional object placeholders and length modifiers', () => {
    expect(rules({ msgid: '%1$@ of %2$@', msgstr: '%2$@ içinde %1$@' })).toEqual([]);
    expect(rules({ msgid: '%ld items', msgstr: '%ld öge' })).toEqual([]);
    expect(rules({ msgid: '%1$ld of %2$d', msgstr: '%1$ld / %2$d' })).toEqual([]);
  });

  it('catches a lost HTML tag', () => {
    expect(
      rules({ msgid: 'Read the <a href="%s">docs</a>.', msgstr: 'Belgeleri okuyun.' }),
    ).toEqual(['printf-placeholders', 'html-tags']);
  });

  it('catches an altered href', () => {
    expect(
      rules({
        msgid: 'See <a href="https://example.com">this</a>.',
        msgstr: '<a href="https://other.example">şuna</a> bakın.',
      }),
    ).toEqual(['html-tags']);
  });

  it('accepts a translated title, because a tooltip is text the reader sees', () => {
    // Real WooCommerce string. Comparing title by value reported every properly
    // translated tooltip as damage.
    const source =
      'by <a href="%1$s" title="Sharing Docs">sharing</a> or ' +
      '<a href="%2$s" title="Transferring Docs">transferring</a>';
    const translation =
      '<a href="%1$s" title="Dokümanları Paylaşma">paylaşarak</a> veya ' +
      '<a href="%2$s" title="Dokümanları Aktarma">aktararak</a>';

    expect(rules({ msgid: source, msgstr: translation })).toEqual([]);
  });

  it('accepts a translated alt, aria-label and placeholder too', () => {
    expect(
      rules({
        msgid: '<img alt="A cat"><input aria-label="Search" placeholder="Type here">',
        msgstr: '<img alt="Bir kedi"><input aria-label="Ara" placeholder="Buraya yazın">',
      }),
    ).toEqual([]);
    expect(
      rules({
        msgid: '<input type="submit" value="Save Changes"><optgroup label="Fruits">',
        msgstr: '<input type="submit" value="Değişiklikleri Kaydet"><optgroup label="Meyveler">',
      }),
    ).toEqual([]);
  });

  it('still catches a changed href, since a placeholder inside it must survive', () => {
    expect(
      rules({ msgid: '<a href="%1$s" title="A">x</a>', msgstr: '<a href="%2$s" title="B">y</a>' }),
    ).toContain('html-tags');
  });

  it('still catches a dropped title', () => {
    // Translating the tooltip is right; losing it is not.
    expect(
      rules({ msgid: '<a href="#" title="Help">x</a>', msgstr: '<a href="#">y</a>' }),
    ).toEqual(['html-tags']);
  });

  it('accepts reordered HTML, because Turkish word order moves it', () => {
    expect(rules({ msgid: '<b>A</b> and <i>B</i>', msgstr: '<i>B</i> ve <b>A</b>' })).toEqual([]);
  });

  it('accepts two links swapping places', () => {
    expect(
      rules({
        msgid: '<a href="%1$s">x</a> / <a href="%2$s">y</a>',
        msgstr: '<a href="%2$s">y</a> / <a href="%1$s">x</a>',
      }),
    ).toEqual([]);
  });

  it('still catches a duplicated tag, since that is a count and not an order', () => {
    expect(rules({ msgid: '<b>A</b>', msgstr: '<b>A</b> <b>B</b>' })).toEqual(['html-tags']);
  });

  it('catches an unclosed tag', () => {
    expect(rules({ msgid: '<strong>Warning</strong>', msgstr: '<strong>Uyarı' })).toEqual([
      'html-tags',
    ]);
  });

  it('catches a brace placeholder that went missing', () => {
    expect(rules({ msgid: '{count} items', msgstr: 'öge' })).toEqual(['brace-placeholders']);
  });

  it('catches a missing plural form', () => {
    expect(
      rules({ msgid: '%s item', msgidPlural: '%s items', msgstr: '%s öge' }),
    ).toEqual(['plural-missing']);
  });

  it('accepts a complete plural', () => {
    expect(
      rules({
        msgid: '%s item',
        msgidPlural: '%s items',
        msgstr: '%s öge',
        msgstrPlural: '%s öge',
      }),
    ).toEqual([]);
  });

  it('catches lost trailing whitespace', () => {
    // Matching is byte-exact, so a trimmed string stops matching next time.
    expect(rules({ msgid: 'SKU: ', msgstr: 'Stok kodu:' })).toEqual(['trailing-whitespace']);
  });

  it('allows a single space for untranslatable articles like "the"', () => {
    expect(rules({ msgid: 'the', msgstr: ' ' })).toEqual([]);
    expect(rules({ msgid: 'the', msgstr: '  ' })).toEqual(['leading-whitespace', 'trailing-whitespace']);
    expect(rules({ msgid: 'Settings', msgstr: ' ' })).toEqual(['leading-whitespace', 'trailing-whitespace']);
  });

  it('reports an empty translation once and stops', () => {
    expect(rules({ msgid: 'Showing %1$s of %2$s', msgstr: '' })).toEqual(['empty']);
  });

  describe('suffix-on-placeholder', () => {
    it('catches printf placeholder with Turkish suffix', () => {
      expect(rules({ msgid: '%s settings', msgstr: "%s'in ayarları" })).toEqual([
        'suffix-on-placeholder',
      ]);
      expect(rules({ msgid: 'Sent to %1$s', msgstr: "%1$s'e gönderildi" })).toEqual([
        'suffix-on-placeholder',
      ]);
    });

    it('catches brace placeholder with Turkish suffix and curly apostrophe', () => {
      expect(rules({ msgid: 'Profile of {user}', msgstr: "{user}'ın profili" })).toEqual([
        'suffix-on-placeholder',
      ]);
      expect(rules({ msgid: 'Sent to {user}', msgstr: '{user}’e gönderildi' })).toEqual([
        'suffix-on-placeholder',
      ]);
      expect(rules({ msgid: 'Message from %(name)s', msgstr: "%(name)s'den mesaj" })).toEqual([
        'suffix-on-placeholder',
      ]);
    });

    it('accepts clean placeholders without apostrophe suffixes', () => {
      expect(rules({ msgid: '%s settings', msgstr: '%s ayarları' })).toEqual([]);
      expect(rules({ msgid: '%s user', msgstr: '%s adlı kullanıcı' })).toEqual([]);
      expect(rules({ msgid: "User '%s'", msgstr: "'%s' kullanıcısı" })).toEqual([]);
      expect(rules({ msgid: '50%% discount', msgstr: '%%50 indirim' })).toEqual([]);
    });
  });

  describe('number-plural-noun', () => {
    it('catches plural noun directly following %d or %u', () => {
      expect(rules({ msgid: '%d files', msgstr: '%d dosyalar' })).toEqual(['number-plural-noun']);
      expect(rules({ msgid: '%1$d files', msgstr: '%1$d dosyalar' })).toEqual([
        'number-plural-noun',
      ]);
      expect(rules({ msgid: '%u plugins', msgstr: '%u eklentiler' })).toEqual([
        'number-plural-noun',
      ]);
    });

    it('accepts singular noun directly following number placeholder', () => {
      expect(rules({ msgid: '%d files', msgstr: '%d dosya' })).toEqual([]);
      expect(rules({ msgid: '%1$d items', msgstr: '%1$d öge' })).toEqual([]);
      expect(rules({ msgid: '%u plugins', msgstr: '%u eklenti' })).toEqual([]);
    });

    it('preserves root words ending in -ler/-lar in the exception list even with case suffixes', () => {
      expect(rules({ msgid: '%d dollars', msgstr: '%d dolar' })).toEqual([]);
      expect(rules({ msgid: '%d dollars', msgstr: '%d dolara satıldı' })).toEqual([]);
      expect(rules({ msgid: '%d dollars', msgstr: '%d dolardan başlayan fiyatlar' })).toEqual([]);
      expect(rules({ msgid: '%d dollars', msgstr: '%d doları aştı' })).toEqual([]);
      expect(rules({ msgid: '%d popular items', msgstr: '%d popüler öge' })).toEqual([]);
      expect(rules({ msgid: '%d cellars', msgstr: '%d kiler' })).toEqual([]);
      expect(rules({ msgid: '%d alarms', msgstr: '%d çalar saat' })).toEqual([]);
      expect(rules({ msgid: '%d modular units', msgstr: '%d modüler bileşen' })).toEqual([]);
      expect(rules({ msgid: '%d controllers', msgstr: '%d controller bulundu' })).toEqual([]);
      expect(rules({ msgid: '%d handlers', msgstr: '%d handler kaydedildi' })).toEqual([]);
    });
  });

  describe('brand rules', () => {
    it('catches brand casing mismatches', () => {
      const failuresWp = checkTranslation(
        unit({ msgid: 'Install WordPress now', msgstr: 'Wordpress kurun' }),
      );
      expect(failuresWp.map((f) => f.rule)).toEqual(['brand-casing']);
      expect(failuresWp[0]!.message).toBe('Brand casing mismatch: "Wordpress" should be "WordPress".');

      expect(rules({ msgid: 'WooCommerce Store', msgstr: 'woocommerce mağazası' })).toEqual([
        'brand-casing',
      ]);
      expect(rules({ msgid: 'GitHub repository', msgstr: 'Github deposu' })).toEqual([
        'brand-casing',
      ]);
      expect(rules({ msgid: 'reCAPTCHA protection', msgstr: 'recaptcha koruması' })).toEqual([
        'brand-casing',
      ]);
      expect(rules({ msgid: 'Follow on Instagram', msgstr: 'İnstagram hesabımızı takip edin' })).toEqual([
        'brand-casing',
      ]);
      expect(
        rules({
          msgid: 'Get plugins on WordPress.org',
          msgstr: 'Eklentileri Wordpress üzerinden edinin',
        }),
      ).toEqual(['brand-casing']);
    });

    it('catches brand suffixes without apostrophe', () => {
      const failures = checkTranslation(
        unit({ msgid: 'Install WordPress', msgstr: 'WordPressi kurun' }),
      );
      expect(failures.map((f) => f.rule)).toEqual(['brand-apostrophe']);
      expect(failures[0]!.message).toBe(
        'Proper noun/brand takes a suffix without an apostrophe: "WordPressi" (use "WordPress\'..." instead).',
      );

      const failuresIg = checkTranslation(
        unit({ msgid: 'Follow on Instagram', msgstr: 'Instagramı takip edin' }),
      );
      expect(failuresIg.map((f) => f.rule)).toEqual(['brand-apostrophe']);
      expect(failuresIg[0]!.message).toBe(
        'Proper noun/brand takes a suffix without an apostrophe: "Instagramı" (use "Instagram\'..." instead).',
      );
    });

    it('accepts a longer word the source itself writes, such as Googlebot', () => {
      const msgid = 'Requested as Googlebot and with a Google search referrer';
      expect(rules({ msgid, msgstr: 'Googlebot olarak ve Google arama yönlendiricisiyle istenir' })).toEqual([]);
      expect(rules({ msgid, msgstr: "Googlebot'un ve Google'ın isteği" })).toEqual([]);
      // A real missing apostrophe in the same string is still caught.
      expect(rules({ msgid, msgstr: 'Googlebot olarak ve Googleda arama ile istenir' })).toEqual(['brand-apostrophe']);
      // The source does not write it: still a suffix without an apostrophe.
      expect(rules({ msgid: 'Google search', msgstr: 'Googlebot arama' })).toEqual(['brand-apostrophe']);
    });

    it('accepts correct brand casing and proper apostrophe suffixes', () => {
      expect(
        rules({ msgid: 'Install WordPress', msgstr: "WordPress'i kurun" }),
      ).toEqual([]);
      expect(
        rules({ msgid: 'Install WordPress', msgstr: 'WordPress’i kurun' }),
      ).toEqual([]);
      expect(
        rules({ msgid: 'Powered by WooCommerce and Jetpack', msgstr: 'WooCommerce ve Jetpack ile güçlendirilmiştir' }),
      ).toEqual([]);
    });

    it('sanitizes HTML tags, URLs, emails, and domains to prevent false positives', () => {
      // Domain wordpress.org should not trigger brand casing
      expect(
        rules({
          msgid: 'Visit wordpress.org for downloads',
          msgstr: 'İndirmeler için wordpress.org adresini ziyaret edin',
        }),
      ).toEqual([]);

      // URL in href should not trigger brand casing
      expect(
        rules({
          msgid: 'See <a href="https://wordpress.org">docs</a>.',
          msgstr: '<a href="https://wordpress.org">Belgeleri</a> inceleyin.',
        }),
      ).toEqual([]);

      // Email address should not trigger brand casing
      expect(
        rules({
          msgid: 'Contact support@woocommerce.com',
          msgstr: 'support@woocommerce.com adresine yazın',
        }),
      ).toEqual([]);
    });

    it('deduplicates failure messages across singular and plural forms', () => {
      const failures = checkTranslation(
        unit({
          msgid: 'Install %s',
          msgidPlural: 'Install %s',
          msgstr: "%s'in ayarları",
          msgstrPlural: "%s'in ayarları",
        }),
      );
      // Both singular and plural violate suffix-on-placeholder, but only 1 failure should be emitted
      expect(failures.length).toBe(1);
      expect(failures[0]!.rule).toBe('suffix-on-placeholder');
    });
  });
});

describe('printf argument identity', () => {
  it('rejects a repeated argument that hides a missing one', () => {
    expect(rules({ msgid: '%1$s and %2$s', msgstr: '%2$s ve %2$s' })).toEqual(['printf-placeholders']);
  });

  it('rejects swapped argument types', () => {
    expect(rules({ msgid: '%s has %d items', msgstr: '%1$d öğe %2$s' })).toEqual(['printf-placeholders']);
  });

  it('rejects an invented argument index', () => {
    expect(rules({ msgid: '%1$s %2$s', msgstr: '%1$s %3$s' })).toEqual(['printf-placeholders']);
  });

  it('rejects a dropped formatted number', () => {
    expect(rules({ msgid: '%.2f MB used', msgstr: 'MB kullanıldı' })).toEqual(['printf-placeholders']);
  });

  it('rejects a changed precision, width or flag', () => {
    expect(rules({ msgid: '%.2f MB', msgstr: '%.1f MB' })).toEqual(['printf-placeholders']);
    expect(rules({ msgid: '%05d', msgstr: '%5d' })).toEqual(['printf-placeholders']);
    expect(rules({ msgid: '%-10s|', msgstr: '%10s|' })).toEqual(['printf-placeholders']);
  });

  it('accepts unnumbered tokens rewritten as numbered ones, in any order', () => {
    expect(rules({ msgid: '%s has %d items', msgstr: '%1$s: %2$d öğe' })).toEqual([]);
    expect(rules({ msgid: '%s has %d items', msgstr: '%2$d öğesi var: %1$s' })).toEqual([]);
  });

  it('rejects reordering unnumbered tokens of different types', () => {
    // Without positions the arguments are consumed in order, so this swaps them.
    expect(rules({ msgid: '%s has %d items', msgstr: '%d öğe, %s' })).toEqual(['printf-placeholders']);
  });

  it('rejects a translation that mixes numbered and unnumbered tokens', () => {
    const failures = checkTranslation(unit({ msgid: '%s of %s', msgstr: '%1$s / %s' }));
    expect(failures.map((f) => f.rule)).toContain('printf-placeholders');
    expect(failures[0]!.message).toContain('mixes');
  });

  it('accepts a positional argument used once where the source used it twice', () => {
    expect(rules({ msgid: '%1$s, %1$s!', msgstr: '%1$s!' })).toEqual([]);
  });

  it('understands flags, width and precision as part of one token', () => {
    expect(rules({ msgid: '%05.2f of %-10s', msgstr: '%2$-10s içinde %1$05.2f' })).toEqual([]);
  });

  it('does not read prose percent signs as placeholders', () => {
    expect(rules({ msgid: '100% sure', msgstr: '%100 emin' })).toEqual([]);
    expect(rules({ msgid: '50% discount', msgstr: '%50 indirim' })).toEqual([]);
  });

  it('lets msgstr[0] carry the placeholders of either source form', () => {
    const base = { msgid: 'One comment', msgidPlural: '%d comments', msgstrPlural: '%d yorum' };
    expect(rules({ ...base, msgstr: '%d yorum' })).toEqual([]);
    expect(rules({ ...base, msgstr: 'Bir yorum' })).toEqual([]);
    expect(rules({ ...base, msgstr: '%s yorum' })).toEqual(['printf-placeholders']);
  });

  it('applies the same either-or to brace placeholders', () => {
    const base = { msgid: 'One item', msgidPlural: '{count} items', msgstrPlural: '{count} öğe' };
    expect(rules({ ...base, msgstr: '{count} öğe' })).toEqual([]);
    expect(rules({ ...base, msgstr: '{total} öğe' })).toEqual(['brace-placeholders']);
  });

  it('does not extend the either-or to msgstr[1]', () => {
    expect(
      rules({ msgid: 'One comment', msgidPlural: '%d comments', msgstr: 'Bir yorum', msgstrPlural: 'Yorumlar' }),
    ).toEqual(['printf-placeholders']);
  });
});

describe('localised wordpress.org URLs', () => {
  const url = (source: string, target: string) =>
    rules({ msgid: `See ${source} now`, msgstr: `Bkz. ${target} şimdi` });

  it.each([
    ['https://wordpress.org/support/', 'https://tr.wordpress.org/support/'],
    ['https://wordpress.org/documentation/article/x/', 'https://tr.wordpress.org/documentation/article/x/'],
    ['https://wordpress.org/support/', 'https://tr.wordpress.org/support'],
    ['https://wordpress.org/support', 'https://wordpress.org/support/'],
    ['https://en-gb.wordpress.org/plugins/', 'https://tr.wordpress.org/plugins/'],
    ['https://example.com/a/', 'https://example.com/a'],
  ])('accepts %s as %s', (source, target) => {
    expect(url(source, target)).toEqual([]);
    expect(url(target, source)).toEqual([]);
  });

  it.each([
    ['https://wordpress.org/support/', 'https://tr.wordpress.org/forums/'],
    ['https://wordpress.org/support/', 'https://tr.wordpress.org/support/?x=1'],
    ['https://wordpress.org/', 'https://api.wordpress.org/'],
    ['https://wordpress.org/', 'https://make.wordpress.org/'],
    ['https://wordpress.org/', 'https://tr.wordpress.com/'],
    ['https://wordpress.org/', 'http://tr.wordpress.org/'],
    ['https://example.com/a', 'https://tr.example.com/a'],
    ['https://example.com/a', 'https://example.com/b'],
  ])('still rejects %s against %s', (source, target) => {
    expect(url(source, target)).toEqual(['url-mismatch']);
    expect(url(target, source)).toEqual(['url-mismatch']);
  });
});

describe('newline and URL checks', () => {
  it('warns about a different number of line breaks without blocking', () => {
    expect(rules({ msgid: 'One\nTwo', msgstr: 'Bir iki' })).toEqual([]);
    expect(rules({ msgid: 'One\nTwo', msgstr: 'Bir\niki' })).toEqual([]);
    expect(checkWarnings(unit({ msgid: 'One\nTwo', msgstr: 'Bir iki' })).map((f) => f.rule)).toEqual(['newline-count']);
  });

  it('blocks a changed URL outside tags but not one that is unchanged', () => {
    expect(
      rules({ msgid: 'See https://example.com/docs.', msgstr: 'Bkz. https://example.org/docs.' }),
    ).toEqual(['url-mismatch']);
    expect(
      rules({ msgid: 'See https://example.com/docs.', msgstr: 'https://example.com/docs adresine bakın.' }),
    ).toEqual([]);
  });

  it('leaves URLs inside tag attributes to html-tags', () => {
    expect(
      rules({ msgid: '<a href="https://a.test">Docs</a>', msgstr: '<a href="https://b.test">Belgeler</a>' }),
    ).toEqual(['html-tags']);
  });
});

describe('checkWarnings', () => {
  const warn = (u: Partial<TranslationUnit>): CheckRule[] => checkWarnings(unit(u)).map((f) => f.rule);

  it('is never part of checkTranslation', () => {
    const u = { msgid: 'Save changes.', msgstr: 'Değişiklikleri kaydet' };
    expect(rules(u)).toEqual([]);
    expect(warn(u)).toEqual(['terminal-punctuation']);
  });

  it('compares the closing mark class, treating ... and … alike', () => {
    expect(warn({ msgid: 'Loading...', msgstr: 'Yükleniyor…' })).toEqual([]);
    expect(warn({ msgid: 'Are you sure?', msgstr: 'Emin misiniz.' })).toEqual(['terminal-punctuation']);
    expect(warn({ msgid: 'Settings', msgstr: 'Ayarlar:' })).toEqual(['terminal-punctuation']);
    expect(warn({ msgid: 'Name:', msgstr: 'Ad:' })).toEqual([]);
  });

  it('flags three dots where the source has an ellipsis', () => {
    expect(warn({ msgid: 'Loading…', msgstr: 'Yükleniyor...' })).toEqual(['ellipsis-char']);
    expect(warn({ msgid: 'Loading', msgstr: 'Yükleniyor...' })).toEqual(['terminal-punctuation']);
  });

  it('flags an untranslated prose string but not brands, code or placeholders', () => {
    expect(warn({ msgid: 'Save changes', msgstr: 'Save changes' })).toEqual(['same-as-source']);
    expect(warn({ msgid: 'Save', msgstr: 'Save' })).toEqual([]);
    expect(warn({ msgid: 'Google Analytics', msgstr: 'Google Analytics' })).toEqual([]);
    expect(warn({ msgid: 'REST API', msgstr: 'REST API' })).toEqual([]);
    expect(warn({ msgid: '%s %d', msgstr: '%s %d' })).toEqual([]);
    expect(warn({ msgid: 'https://example.com/docs', msgstr: 'https://example.com/docs' })).toEqual([]);
  });

  it('flags a run of spaces the source does not have', () => {
    expect(warn({ msgid: 'Save changes', msgstr: 'Değişiklikleri  kaydet' })).toEqual(['double-space']);
    expect(warn({ msgid: 'Save  changes', msgstr: 'Değişiklikleri  kaydet' })).toEqual([]);
  });

  it('checks the plural pair too and is empty without a translation', () => {
    expect(
      warn({ msgid: 'One item.', msgidPlural: '%d items.', msgstr: 'Bir öğe.', msgstrPlural: '%d öğe' }),
    ).toEqual(['terminal-punctuation']);
    expect(warn({ msgid: 'Save', msgstr: '' })).toEqual([]);
  });
});

describe('brand casing follows the source', () => {
  it('accepts an all-caps brand when the source is all caps', () => {
    expect(rules({ msgid: 'WORDPRESS SETTINGS', msgstr: 'WORDPRESS AYARLARI' })).toEqual([]);
  });

  it('still rejects a casing the source does not use', () => {
    expect(rules({ msgid: 'WORDPRESS SETTINGS', msgstr: 'Wordpress ayarları' })).toEqual(['brand-casing']);
    expect(rules({ msgid: 'WordPress settings', msgstr: 'WORDPRESS ayarları' })).toEqual(['brand-casing']);
  });
});

describe('printf: Turkish percent + number + suffix is not a placeholder', () => {
  it.each([
    ['50% off', '%50si indirim'],
    ['Up to 20% off', '%20den fazla indirim'],
    ['20% of users', 'kullanıcıların %20si'],
    ['Save 10% today', 'Bugün %10da tasarruf'],
    ['15% discount', '%15de indirim'],
    ['5% off', '%5sini'],
    ['Only 5% left', '%5i kaldı'],
    ['Sale 30% off', '%30u'],
    ['Fee is 3%', 'Ücret %3f'],
  ])('%j -> %j passes', (msgid, msgstr) => {
    expect(rules({ msgid, msgstr })).toEqual([]);
  });

  it.each([
    ['%d px', '%dpx'],
    ['%d kb', '%dkb'],
    ['%5s done', '%5s bitti'],
    ['%5s done', '%5sini bitti'],
    ['%.2f MB', '%.2f MB'],
    ['%-10s end', '%-10s son'],
    ['%05.2f', '%05.2f'],
    ['%1$s of %2$s', '%2$s içinde %1$s'],
    ['% d items', '% d öğe'],
    ['%s%%', '%s%%'],
    ['Only 50% left', "%50'den az kaldı"],
    ['%d%% complete', '%%%d tamamlandı'],
    ['Down %f%% from %s', '%2$s öğesinden itibaren %%%1$f aşağı'],
  ])('%j -> %j passes', (msgid, msgstr) => {
    expect(rules({ msgid, msgstr })).toEqual([]);
  });

  it.each([
    ['%1$s %2$s', '%1$s %1$s'],
    ['%s %s', '%s %d'],
    ['%1$s %2$s', '%1$s %3$s'],
    ['%s %.2f', '%s'],
    ['%5s done', 'bitti'],
    ['%5s done', '%10s bitti'],
    ['Down %f%% from %s', '%s öğesinden itibaren %%%f aşağı'],
  ])('%j -> %j fails', (msgid, msgstr) => {
    expect(rules({ msgid, msgstr })).toEqual(['printf-placeholders']);
  });
});

describe('url-mismatch normalisation', () => {
  const url = (source: string, target: string) =>
    rules({ msgid: `See ${source} now`, msgstr: `Bkz. ${target} şimdi` });

  it('compares scheme and host case-insensitively, path exactly', () => {
    expect(url('https://Example.COM/a', 'HTTPS://example.com/a')).toEqual([]);
    expect(url('https://example.com/A', 'https://example.com/a')).toEqual(['url-mismatch']);
  });

  it('treats %s and %1$s inside a URL as the same placeholder', () => {
    expect(url('https://example.com/?p=%s', 'https://example.com/?p=%1$s')).toEqual([]);
  });

  it('matches a bare scheme followed by punctuation or whitespace consistently', () => {
    expect(
      rules({
        msgid: 'Update WordPress Address to use https://.',
        msgstr: 'WordPress adresini https:// kullanacak şekilde güncelleyin.',
      }),
    ).toEqual([]);
    expect(
      rules({
        msgid: 'Update WordPress Address to use https://.',
        msgstr: 'WordPress adresini http:// kullanacak şekilde güncelleyin.',
      }),
    ).toEqual(['url-mismatch']);
    expect(
      rules({
        msgid: 'Update WordPress Address to use https://.',
        msgstr: 'WordPress adresini güncelleyin.',
      }),
    ).toEqual(['url-mismatch']);
  });
});

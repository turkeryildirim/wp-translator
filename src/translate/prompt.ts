import type { TranslationContext } from './types.ts';

/**
 * Both providers are coding agents whose models can reach for a shell or a file
 * read instead of answering, which spends the turn and returns nothing. Measured
 * against agy, this line is what stops it.
 */
export const NO_TOOLS =
  'Bu bir metin görevidir. Hiçbir araç, komut ya da dosya okuma kullanma; ' +
  'yalnızca istenen JSON yapısını döndür.';

/**
 * Build the instruction that accompanies the JSON payload.
 *
 * Where the payload itself sits differs per provider — opencode attaches it as a
 * file, agy carries it inline — so this says only that there is one. The
 * terminology block is the part that does the real work: consistency across the
 * strings nobody has translated before comes from telling the model how each
 * known term has already been translated.
 */
export function buildPrompt(context: TranslationContext): string {
  const sections = [
    NO_TOOLS,
    '',
    'Sana verilen JSON, bir WordPress projesinden İngilizce arayüz metinlerinin listesidir.',
    'Her öğenin "s" değerini Türkçeye (tr_TR) çevir. "p" varsa İngilizce çoğul biçimdir, onu da çevir.',
    '"c" varsa gettext bağlamıdır; anlamı belirlemek için kullan, çevrilecek metin olarak alma.',
    '"n" varsa geliştiricinin çevirmenlere notudur; yer tutucuları ve bağlamı anlamak için kullan, asla çevirme ve çıktıya ekleme.',
    '',
    'ÇIKTI BİÇİMİ — buna harfiyen uy:',
    '- Yalnızca bir JSON dizisi döndür. Açıklama, giriş cümlesi, markdown çiti yazma.',
    '- Her öğe: {"i": <aynı id>, "t": "<Türkçe çeviri>"}; "p" verilmişse ayrıca "tp".',
    '- Girdideki her "i" için tam olarak bir öğe döndür. Yeni id uydurma, hiçbirini atlama.',
    '',
    'ÇEVİRİ KURALLARI:',
    '- Yer tutucuları (%s, %d, %1$s, %@) kaynaktakiyle aynı sayıda ve aynı biçimde koru.',
    '- HTML etiketlerini ve yapısal özniteliklerini (href, src, class, id, target…) olduğu gibi koru.',
    '- Ama kullanıcıya görünen öznitelik metinlerini ÇEVİR: title, alt, aria-label, placeholder.',
    '  Örnek: <a href="%1$s" title="Sharing Docs"> → <a href="%1$s" title="Paylaşma belgeleri">',
    '  Özniteliği silme; yalnızca değerini çevir.',
    '- Yer tutucuların ve etiketlerin SIRASI değişebilir — Türkçe söz dizimi bunu gerektirir.',
    '  Sayıları ve biçimleri aynı kaldığı sürece serbestsin: "%1$s in %2$s" → "%2$s içinde %1$s".',
    '- Numarasız yer tutucuların (%s, %d) sırasını değiştirme; sıra değişecekse %1$s, %2$s biçimine çevir.',
    '- URL\'leri olduğu gibi bırak.',
    '- Satır sonlarını (\\n) ve baştaki/sondaki boşlukları kaynaktaki gibi bırak.',
    '- Kaynak nokta ile bitmiyorsa çeviri de bitmesin.',
    '',
    'ÇOĞUL BİÇİMLERİ (tr_TR: nplurals=2; plural=(n>1)):',
    '- "t" (msgstr[0]) n=0 ve n=1 için, "tp" ise n>1 için gösterilir.',
    '- Sayıdan sonra Türkçe ad tekil kalır: "%d yorum" yazılır, "%d yorumlar" yazılmaz.',
    '- "t" sayı yer tutucusunu içerebilir ("%d yorum"); "t" ile "tp" çoğunlukla aynıdır.',
  ];

  const project = describeProject(context);
  if (project) sections.push('', 'PROJE:', project);

  if (context.terms.length > 0) {
    sections.push(
      '',
      'SÖZLÜK — bu terimler insan çevirmenlerce onaylanmıştır. Geçtikleri yerde bu karşılıkları kullan.',
      '[resmî] işaretli olanlar WordPress\'in resmî sözlüğündendir ve diğerlerine göre önceliklidir.',
      'Bir terimin birden fazla karşılığı varsa bağlama uyanı seç.',
      '',
      ...context.terms.map(formatTerm),
    );
  }

  if (context.styleGuide.trim()) {
    sections.push('', 'ÜSLUP REHBERİ:', context.styleGuide.trim());
  }

  if (context.correcting) {
    sections.push(
      '',
      'DÜZELTME — bu öğeler daha önce çevrildi ama denetimden geçmedi.',
      '"wrong" (çoğulu "wrongPlural") reddedilen çeviri, "why" ret nedenidir. "s" değerini, nedeni giderecek şekilde yeniden çevir:',
      '- Kaynaktaki her etiketi ve yer tutucuyu aynı sayıda kullan; kaynakta olmayanı (eksik kapanış etiketi dahil) ekleme.',
      '- Yer tutucuya kesme işaretiyle ek getirme; cümleyi ek gerekmeyecek biçimde kur: "%s\'den büyük" yerine "şundan büyük: %s".',
      '- Yüzdeyi kaynaktaki gibi %% ile yaz: "30%%" → "%%30".',
      '- Süslü ayraç içindeki metni olduğu gibi bırak.',
    );
  }

  return sections.join('\n');
}

function formatTerm(term: {
  source: string;
  readings: readonly { translation: string; pos?: string; note?: string; official?: boolean }[];
}): string {
  const readings = term.readings
    .map((reading) => {
      const official = reading.official ? ' [resmî]' : '';
      const pos = reading.pos ? ` (${reading.pos})` : '';
      const note = reading.note ? ` — ${collapse(reading.note)}` : '';
      return `${reading.translation}${official}${pos}${note}`;
    })
    .join(' | ');
  return `- ${term.source} = ${readings}`;
}

function describeProject(context: TranslationContext): string {
  const project = context.project;
  if (!project) return '';

  const parts: string[] = [];
  if (project.name) parts.push(project.name);
  if (project.family) parts.push(`family: ${project.family}`);
  if (project.description) parts.push(collapse(project.description));
  if (project.readme) parts.push(collapse(project.readme).slice(0, 1200));
  return parts.join('\n');
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** Longest developer note sent with a string. */
export const MAX_NOTE = 300;

/** A unit's `#.` comments as the request's `n`: collapsed, capped, undefined when empty. */
export function developerNote(comments: string | null | undefined): string | undefined {
  const note = collapse(comments ?? '');
  return note ? note.slice(0, MAX_NOTE) : undefined;
}

/**
 * The prompt's static text: everything `buildPrompt` says before any project,
 * term or style guide is added. Cached answers are keyed on its digest, so
 * rewording an instruction retires the answers given under the old one.
 */
export const PROMPT_TEMPLATE: string = buildPrompt({ styleGuide: '', terms: [] });

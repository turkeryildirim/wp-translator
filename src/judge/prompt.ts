import { createHash } from 'node:crypto';
import { NO_TOOLS } from '../translate/prompt.ts';
import type { Term } from '../glossary/terminology.ts';
import type { OpenSubmission, Submission } from './verdict.ts';

export interface JudgeContext {
  styleGuide: string;
  terms: Term[];
}

/** One submission as the model sees it. Ids travel opaquely, as in translation. */
export interface JudgeItem {
  i: number;
  s: string;
  p?: string;
  /** `msgctxt`: what the string is used for. Disambiguates, and is never translated. */
  c?: string;
  t: string;
  tp?: string;
  /** Verification token the reply must echo back unchanged. */
  k: string;
  /** Hints from local checks and the glossary, for the reviewer to weigh. */
  h?: string[];
}

/**
 * A short code tied to one item's position AND text, which the model must echo.
 *
 * Why a token and not a source prefix: a prefix has to survive the model's
 * copying (quotes, entities, trimming, Unicode normalisation, truncation) and
 * the comparison would need fuzzy rules that can themselves be wrong. A fixed
 * six-character hex string is copied or it is not, and the check is one exact
 * comparison. Because it hashes the text too, a reply that shifted verdicts
 * onto the wrong rows cannot carry matching tokens by accident.
 */
export const echoToken = (submission: Submission, index: number): string =>
  createHash('sha256')
    .update([index, submission.source, submission.translation].join('\u001f'))
    .digest('hex')
    .slice(0, 6);

/**
 * Ask whether each submitted translation obeys the rules, and what the model
 * would have written instead.
 *
 * Both are asked for because the owner is reviewing somebody else's work: a
 * verdict alone says a translation is wrong without saying what right looks
 * like, and the two side by side is what makes a decision quick.
 */
export function buildJudgePrompt(context: JudgeContext): string {
  const sections = [
    NO_TOOLS,
    '',
    'Aşağıdaki JSON, bir WordPress projesine BAŞKA çevirmenler tarafından gönderilmiş',
    've henüz onaylanmamış çevirilerdir. Her öğede "s" İngilizce kaynak, "t" gönderilen',
    'Türkçe çeviridir. "p" varsa İngilizce çoğul, "tp" gönderilen çoğul çeviridir.',
    '"c" varsa dizgenin gettext bağlamıdır (msgctxt): dizgenin arayüzde nerede ve ne olarak',
    'kullanıldığını söyler, anlamını belirler ve ÇEVRİLMEZ. Aynı İngilizce kelimenin iki',
    'bağlamda iki ayrı karşılığı olabilir; kararı o bağlama göre ver.',
    '',
    'Görevin ÇEVİRMEK DEĞİL, DENETLEMEK: her çeviri aşağıdaki kurallara ve sözlüğe',
    'uyuyor mu? Ayrıca sen nasıl çevirirdin?',
    '"h" varsa yerel kontrollerden ve sözlükten gelen İPUÇLARIDIR; tartarak değerlendir.',
    'Sözlükteki karşılık o terim için güçlü bir kanıttır, ancak farklı bir bağlamda başka',
    'doğru karşılıklar da kabul edilebilir; "h" tek başına ret nedeni değildir.',
    '',
    'ÇIKTI BİÇİMİ — buna harfiyen uy:',
    '- Her öğe: {"i": <aynı id>, "k": "<aynı kod>", "ok": true|false, "why": "<kısa gerekçe>", "mine": "<senin çevirin>"}',
    '- "k" her öğenin doğrulama kodudur: girdideki "k" değerini HARFİYEN, değiştirmeden geri yaz.',
    '  "i" numaraları girdidekiyle aynı olmalı (0\'dan başlar); kaydırma, yeniden numaralandırma yapma.',
    '- "ok": çeviri kabul edilebilir mi. Farklı ama doğru bir ifade KABUL EDİLİR;',
    '  senin çevirinle birebir aynı olması gerekmez.',
    '- "ok": false ise "why" hangi kuralın çiğnendiğini söyler. true ise "why" boş olabilir.',
    '- "why" Türkçe ve tek cümle olsun.',
    '- Girdideki her "i" için tam olarak bir öğe döndür. Yeni id uydurma, hiçbirini atlama.',
    '',
    'NE ZAMAN "ok": false:',
    '- Yer tutucular (%s, %d, %1$s, %@) sayı ya da biçim olarak kaynaktan farklıysa.',
    '- HTML etiketleri ya da yapısal öznitelikleri (href, src, class, id) bozulmuşsa.',
    '- Anlam yanlışsa ya da kaynağın söylemediği bir şey söylüyorsa.',
    '- Sözlükteki terim karşılıkları yerine başka karşılıklar kullanılmışsa.',
    '- Üslup rehberindeki bir kural çiğnenmişse (özellikle büyük harf düzeni).',
    '',
    'NE ZAMAN "ok": true:',
    '- Anlam doğru, kurallara uygun, yer tutucular yerinde — ifade senin seçeceğinden',
    '  farklı olsa bile. Üslup tercihi yüzünden reddetme.',
    '- Kaynağın birden fazla geçerli Türkçe karşılığı olabilir (örn. Continue -> Devam et / İlerle;',
    '  Enabled -> Etkin / Etkinleştirildi; Rating -> Puan / Değerlendirme). Sözlükteki ilk karşılıktan',
    '  farklı olsa da bağlama ve anlama uygunsa KABUL ET (ok: true).',
  ];

  if (context.terms.length > 0) {
    sections.push(
      '',
      'SÖZLÜK — bu karşılıklar insan çevirmenlerce onaylanmıştır:',
      ...context.terms.map(formatTerm),
    );
  }

  if (context.styleGuide.trim()) sections.push('', 'ÜSLUP REHBERİ:', context.styleGuide.trim());

  return sections.join('\n');
}

/**
 * The judge prompt's static text: everything `buildJudgePrompt` says before any
 * term or style guide is added. The judgement cache key carries its digest, so
 * rewording an instruction retires the verdicts given under the old one.
 */
export const JUDGE_PROMPT_TEMPLATE: string = buildJudgePrompt({ styleGuide: '', terms: [] });

/** `source: reading (pos) — note / reading …`, as the translate prompt writes it. */
export function formatTerm(term: Term): string {
  const readings = term.readings
    .map((reading) => {
      const pos = reading.pos ? ` (${reading.pos})` : '';
      const note = reading.note ? ` — ${collapse(reading.note)}` : '';
      return `${reading.translation}${pos}${note}`;
    })
    .join(' / ');
  return `- ${term.source}: ${readings}`;
}

const collapse = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The submissions as a payload, ids renumbered per batch as translation does. */
export const toJudgeItems = (submissions: readonly OpenSubmission[]): JudgeItem[] =>
  submissions.map((submission, index) => ({
    i: index,
    s: submission.source,
    ...(submission.sourcePlural ? { p: submission.sourcePlural } : {}),
    ...(submission.context ? { c: submission.context } : {}),
    t: submission.translation,
    ...(submission.translationPlural ? { tp: submission.translationPlural } : {}),
    k: echoToken(submission, index),
    ...(submission.evidence && submission.evidence.length > 0 ? { h: submission.evidence } : {}),
  }));

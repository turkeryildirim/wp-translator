import { describe, expect, it, vi } from 'vitest';
import { openDb } from '../src/db/open.ts';
import { checkTranslation } from '../src/quality/check.ts';
import { repairTranslationUnit } from '../src/quality/repair.ts';
import { proposeTranslations } from '../src/server/propose.ts';
import { resolvePendingSubmissions } from '../src/server/resolvePending.ts';
import { restoreTagSpelling } from '../src/text/tags.ts';
import { parseResponse, reconcile } from '../src/translate/opencode.ts';
import { buildPrompt, PROMPT_TEMPLATE } from '../src/translate/prompt.ts';
import { UnreadableReply, type ResponseItem, type TranslationRequest } from '../src/translate/types.ts';

const rules = (msgid: string, msgstr: string) =>
  checkTranslation({ ordinal: 0, msgid, msgstr }).map((failure) => failure.rule);

describe('a damaged reply', () => {
  it('reads a text whose own quotes were not escaped', () => {
    const text = '[{"i":20,"t":"Adresler"},{"i":25,"t":""Blok" bağlantıyı kapatır. "Ön bellek", lisans içindir."},\n{"i":26,"t":"a \\"b\\" c","tp":"<a href="x">d</a>"}]';
    expect(parseResponse(text)).toEqual([
      { i: 20, t: 'Adresler' },
      { i: 25, t: '"Blok" bağlantıyı kapatır. "Ön bellek", lisans içindir.' },
      { i: 26, t: 'a "b" c', tp: '<a href="x">d</a>' },
    ]);
  });

  it('leaves out an element that was cut off, also when its text holds a closing brace', () => {
    expect(parseResponse('[{"i":0,"t":"Kaydet"},{"i":1,"t":"Sil')).toEqual([{ i: 0, t: 'Kaydet' }]);
    expect(parseResponse('[{"i":0,"t":"Kaydet"},{"i":1,"t":"Kullan {"a":"b"} sonra')).toEqual([{ i: 0, t: 'Kaydet' }]);
  });

  it('leaves out an element with a key nobody asked for', () => {
    expect(parseResponse('[{"i":0,"t":"A"},{"i":1,"t":""B" c","note":"x"}]')).toEqual([{ i: 0, t: 'A' }]);
  });

  it('never glues an unrecognised element onto the one before it', () => {
    for (const next of ['{"i":1,"t":“İptal"}', '{"i":1,"t":İptal"}', '{"t":“İptal","i":1}']) {
      expect(() => parseResponse(`[{"i":0,"t":""Kay"det"},\n${next}]`)).toThrow(/did not return a JSON array/);
      expect(parseResponse(`[{"i":5,"t":"Tamam"},{"i":0,"t":"Kaydet"},\n${next}]`)).toEqual([{ i: 5, t: 'Tamam' }]);
    }
  });

  it('hands on what an incomplete reply does hold', () => {
    try {
      reconcile({ items: [{ i: 0, s: 'A' }, { i: 1, s: 'B' }], context: { styleGuide: '', terms: [] } }, [{ i: 1, t: 'Be' }]);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UnreadableReply);
      expect((error as UnreadableReply).items).toEqual([{ i: 1, t: 'Be' }]);
    }
  });
});

describe('tag spelling', () => {
  it('puts the spelling of the source back', () => {
    const source = 'See <a href="https://x.org/?a=1&amp;b=2">this</a><br/>and<br />that';
    const answer = 'Şuna <a href="https://x.org/?a=1&b=2">bakın</a><br />ve<br />buna';
    const fixed = repairTranslationUnit(source, answer).translation;
    expect(fixed).toBe('Şuna <a href="https://x.org/?a=1&amp;b=2">bakın</a><br/>ve<br />buna');
    expect(rules(source, fixed)).toEqual([]);
  });

  it('touches nothing that differs in more than spelling', () => {
    const source = '<a href="/a?x=1&amp;y=2">a</a><br/>';
    for (const answer of ['<a href="/a?x=1&y=3">a</a><br/>', 'a<br /><br />', '<b>a</b>']) {
      expect(restoreTagSpelling(source, answer)).toBe(answer);
    }
  });
});

describe('the checks', () => {
  it('refuse a lone % in a printf text', () => {
    for (const bad of ['%30%% indirim', '%0.5–2.5%% indirim', '%%30 indirim % x']) {
      expect(rules('30%% off', bad)).toContain('printf-placeholders');
    }
    expect(rules('30%% off', '%%30 indirim')).toEqual([]);
    expect(rules('%d%% of %s', '%2$s için %%%1$d')).toEqual([]);
    expect(rules('50% off', '%50 indirim')).toEqual([]);
  });

  it('read #%d as an identifier, and %d as a count', () => {
    expect(rules('Booking #%d Details', 'Rezervasyon #%d ayrıntıları')).toEqual([]);
    expect(rules('%d files', '%d dosyalar')).toEqual(['number-plural-noun']);
  });
});

describe('asking again', () => {
  const run = async (items: string[], replies: ((request: TranslationRequest) => ResponseItem[])[]) => {
    const db = openDb(':memory:');
    const translate = vi.fn(async (request: TranslationRequest) => replies[translate.mock.calls.length - 1]!(request));
    const ask = () =>
      proposeTranslations(
        db,
        { items: items.map((source, id) => ({ id: id + 1, source })) },
        { provider: { name: 'claude', translate }, staggerMs: 0, lanes: 1 },
      );
    const logs = () => db.prepare(`SELECT level, message FROM system_logs WHERE level <> 'info'`).all() as { level: string; message: string }[];
    return { ask, translate, logs };
  };
  const SOURCE = 'Larger than %s.';

  it('shows the model only the refused answer and why, and keeps the correction', async () => {
    const { ask, translate } = await run(['Save', SOURCE], [
      () => [{ i: 0, t: 'Kaydet' }, { i: 1, t: "%s'den büyük." }],
      () => [{ i: 1, t: 'Şundan büyük: %s.' }],
    ]);
    expect((await ask()).proposals.map((p) => p.translation)).toEqual(['Kaydet', 'Şundan büyük: %s.']);

    const second = translate.mock.calls[1]![0];
    expect(second.items).toHaveLength(1);
    expect(second.items[0]).toMatchObject({ i: 1, s: SOURCE, wrong: "%s'den büyük." });
    expect(second.items[0]!.why).toContain("%s'den");
    expect(buildPrompt(second.context)).toContain('"wrong"');
    expect(PROMPT_TEMPLATE).not.toContain('"wrong"');

    expect((await ask()).proposals.map((p) => p.from)).toEqual(['memory', 'memory']);
    expect(translate).toHaveBeenCalledTimes(2);
  });

  it('asks once: a correction that is refused too, or fails, costs nothing else', async () => {
    const bad = () => [{ i: 0, t: 'Kaydet' }, { i: 1, t: "%s'den büyük." }];
    const still = await run(['Save', SOURCE], [bad, () => [{ i: 1, t: "%s'dan büyük." }]]);
    expect((await still.ask()).proposals[1]!.reason).toContain("%s'den");
    expect(still.translate).toHaveBeenCalledTimes(2);

    const failing = await run(['Save', SOURCE], [bad, () => { throw new Error('quota'); }]);
    expect((await failing.ask()).proposals[0]!.translation).toBe('Kaydet');
    expect(failing.translate).toHaveBeenCalledTimes(2);
    expect(failing.logs()).toMatchObject([{ level: 'warn', message: expect.stringContaining('quota') }]);
  });

  it('asks again only for what a damaged reply left out, and uses the rest when that fails', async () => {
    const partial = () => { throw new UnreadableReply('missing 1', [{ i: 0, t: 'Kaydet' }]); };
    const healed = await run(['Save', 'Delete'], [partial, () => [{ i: 1, t: 'Sil' }]]);
    expect((await healed.ask()).proposals.map((p) => p.translation)).toEqual(['Kaydet', 'Sil']);
    expect(healed.translate.mock.calls[1]![0].items.map((item) => item.i)).toEqual([1]);

    const lost = await run(['Save', 'Delete'], [partial, () => { throw new UnreadableReply('no JSON'); }]);
    expect((await lost.ask()).proposals.map((p) => p.translation)).toEqual(['Kaydet', undefined]);
    expect(lost.logs()).toMatchObject([{ level: 'error', message: expect.stringContaining('1 metin') }]);
  });

  it('leaves a submission undecided when the model gave no readable answer for it', async () => {
    const partial = () => { throw new UnreadableReply('missing 1', [{ i: 0, t: 'Kaydet' }]); };
    const provider = { name: 'claude', translate: vi.fn().mockImplementationOnce(async () => partial()).mockImplementation(async () => { throw new UnreadableReply('no JSON'); }) };
    const { judgements } = await resolvePendingSubmissions(
      openDb(':memory:'),
      { projectPath: 'wp-plugins/x', items: [{ id: 1, source: 'Save', translation: 'Kaydet' }, { id: 2, source: 'Delete', translation: 'Sil' }] },
      { provider, staggerMs: 0, lanes: 1 },
    );
    // `flagged` would let the queue reject it.
    expect(judgements.map((j) => [j.id, j.verdict])).toEqual([[1, 'agreed'], [2, 'unknown']]);
  });

  it('leaves a submission undecided when the proposal itself is refused by the checks', async () => {
    const provider = { name: 'claude', translate: async () => [{ i: 0, t: "%s'den büyük." }] };
    const { judgements } = await resolvePendingSubmissions(
      openDb(':memory:'),
      { projectPath: 'wp-plugins/x', items: [{ id: 1, source: SOURCE, translation: 'Şundan büyük: %s.' }] },
      { provider, staggerMs: 0, lanes: 1 },
    );
    expect(judgements).toMatchObject([{ id: 1, verdict: 'unknown', reason: expect.stringContaining('kontrole takıldı') }]);
  });

  it('still fails when nothing was readable or the tool itself failed', async () => {
    const unreadable = () => { throw new UnreadableReply('no JSON'); };
    await expect((await run(['Save'], [unreadable, unreadable])).ask()).rejects.toThrow(/no JSON/);
    const partial = () => { throw new UnreadableReply('missing 1', [{ i: 0, t: 'Kaydet' }]); };
    const down = () => { throw new Error('quota'); };
    await expect((await run(['Save', 'Delete'], [partial, down])).ask()).rejects.toThrow(/quota/);
  });
});

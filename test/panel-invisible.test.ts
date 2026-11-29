import { describe, expect, it } from 'vitest';
import { hasInvisible, reveal } from '../panel/src/invisible.ts';

describe('invisible characters outside the BMP', () => {
  it('marks a Unicode tag character, which is two UTF-16 units', () => {
    // Walking code units saw two lone surrogates that matched no class, so the
    // very characters used to smuggle hidden text through a catalogue passed.
    expect('\u{E0020}'.length).toBe(2);
    expect(hasInvisible('ok\u{E0020}')).toBe(true);
  });

  it('names the whole code point, not half a surrogate pair', () => {
    const marks = reveal('a\u{E0041}b').filter((segment) => segment.mark);

    expect(marks).toHaveLength(1);
    expect(marks[0]!.text).toBe('‹U+E0041›');
  });

  it('leaves visible astral characters alone', () => {
    expect(hasInvisible('emoji \u{1F600} and \u{1D11E}')).toBe(false);
    expect(reveal('\u{1F600}')).toEqual([{ text: '\u{1F600}', mark: false }]);
  });

  it('keeps the space-run rules working next to astral characters', () => {
    // The lookahead for runs of spaces indexes the string; it must index code
    // points now, or a pair before the run shifts every position.
    const segments = reveal('\u{1F600}  x');

    expect(segments.map((s) => s.mark)).toEqual([false, true, false]);
    expect(segments[1]!.text).toBe('··');
  });
});

describe('the characters a marker stands for', () => {
  const raws = (value: string): string[] =>
    reveal(value).filter((s) => s.mark).map((s) => s.raw!);

  it('carries the real run of spaces, the newline, the NBSP and a nameless code point', () => {
    expect(raws('a   b')).toEqual(['   ']);
    expect(raws('trailing ')).toEqual([' ']);
    expect(raws('a\nb')).toEqual(['\n']);
    expect(raws('a b')).toEqual([' ']);
    expect(raws('a\tb')).toEqual(['\t']);
    expect(raws('a‎b')).toEqual(['‎']);
    expect(raws('a\u{E0041}b')).toEqual(['\u{E0041}']);
  });

  it('rebuilds the original text from the segments', () => {
    const value = ' a  b\t\n c‎ ';
    const rebuilt = reveal(value).map((s) => (s.mark ? s.raw : s.text)).join('');
    expect(rebuilt).toBe(value);
  });

  it('leaves plain segments without raw', () => {
    expect(reveal('plain')).toEqual([{ text: 'plain', mark: false }]);
  });
});

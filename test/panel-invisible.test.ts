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

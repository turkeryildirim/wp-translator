import { describe, expect, it } from 'vitest';
import { decodeEntities, entityChar, NAMED_ENTITIES } from '../src/text/entities.ts';

describe('the entity table', () => {
  it.each([
    ['&nbsp;', '\u00a0'],
    ['&copy;', '©'],
    ['&times;', '×'],
    ['&yuml;', 'ÿ'],
    ['&rarr;', '→'],
    ['&#8594;', '→'],
    ['&#x2192;', '→'],
    ['&#X2192;', '→'],
    ['&#151;', '—'],
    ['&#039;', "'"],
    ['&equals;', '='],
    ['&NewLine;', '\n'],
    ['&apos;', "'"],
    ['&bsol;', '\\'],
    ['&CounterClockwiseContourIntegral;', '∳'],
    ['&#128640;', '🚀'],
    ['&unknown;', null],
    ['&#0;', null],
    ['&#xD800;', null],
    ['&copy', null],
    ['copy', null],
  ])('%s is %j', (entity, char) => {
    expect(entityChar(entity)).toBe(char);
  });

  it('gives every name a character (a few are two code points)', () => {
    expect(NAMED_ENTITIES.size).toBe(2125);
    for (const [name, char] of NAMED_ENTITIES) {
      expect([...char].length, name).toBeLessThanOrEqual(2);
      expect(char, name).not.toBe('');
    }
  });

  it('decodes once, and leaves what it does not know', () => {
    expect(decodeEntities('A &amp; B &lt;b&gt; &foo; &amp;lt; &')).toBe('A & B <b> &foo; &lt; &');
  });
});

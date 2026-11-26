import { describe, expect, it } from 'vitest';
import { insertAtCaret } from '../panel/src/insertAtCaret.ts';

describe('insertAtCaret', () => {
  it('inserts at the caret and puts the caret after the text', () => {
    expect(insertAtCaret('abcd', 2, 2, ' ')).toEqual({ value: 'ab cd', caret: 3 });
  });

  it('replaces the selection', () => {
    expect(insertAtCaret('abcd', 1, 3, '\t')).toEqual({ value: 'a\td', caret: 2 });
  });

  it('appends when no field has had focus', () => {
    expect(insertAtCaret('abc', null, null, '\n')).toEqual({ value: 'abc\n', caret: 4 });
    expect(insertAtCaret('', null, null, '  ')).toEqual({ value: '  ', caret: 2 });
  });

  it('keeps a stale caret inside the value', () => {
    expect(insertAtCaret('ab', 10, 12, 'x')).toEqual({ value: 'abx', caret: 3 });
  });
});

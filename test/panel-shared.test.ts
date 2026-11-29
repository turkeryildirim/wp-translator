import { describe, expect, it } from 'vitest';
import { isBlocked } from '../panel/src/blocked.ts';
import { POS_OPTIONS, formatPos } from '../panel/src/pos.ts';
import { createTicket } from '../panel/src/ticket.ts';

describe('the one parts-of-speech table', () => {
  it('has every word the dropdowns offer, pronoun and preposition included', () => {
    const values = POS_OPTIONS.map((pos) => pos.value);

    expect(values).toEqual(
      expect.arrayContaining([
        'noun', 'verb', 'adjective', 'adverb', 'pronoun', 'preposition', 'expression', 'abbreviation',
      ]),
    );
    expect(new Set(values).size).toBe(values.length);
  });

  it('formats every option the same way wherever it is shown', () => {
    for (const pos of POS_OPTIONS) expect(formatPos(pos.value)).toBe(pos.short);
    expect(formatPos('pronoun')).toBe('Zamir (pron)');
    expect(formatPos('preposition')).toBe('Edat (prep)');
  });

  it('keeps the words that are not parts of speech', () => {
    expect(formatPos('auto')).toBe('Otomatik');
    expect(formatPos(null)).toBe('Genel');
    expect(formatPos('interjection')).toBe('interjection');
  });
});

describe('what "blocked" means', () => {
  it('counts the stored flag', () => {
    expect(isBlocked({ blocked: 1, failures: [] })).toBe(true);
  });

  it('counts a failure the checks reported even when the flag is clear', () => {
    expect(isBlocked({ blocked: 0, failures: [{ rule: 'x' }] })).toBe(true);
  });

  it('is false when neither says so', () => {
    expect(isBlocked({ blocked: 0, failures: [] })).toBe(false);
  });
});

describe('request sequencing', () => {
  it('lets only the newest request answer', () => {
    const ticket = createTicket();
    const first = ticket.next();
    const second = ticket.next();

    expect(ticket.isCurrent(first)).toBe(false);
    expect(ticket.isCurrent(second)).toBe(true);
  });
});

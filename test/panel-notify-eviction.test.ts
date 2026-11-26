import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dismiss, notes, notify } from '../panel/src/notify.ts';

beforeEach(() => {
  vi.useFakeTimers();
  while (notes.length) dismiss(notes[0]!.id);
});
afterEach(() => vi.useRealTimers());

describe('what the corner gives up when it is full', () => {
  it('evicts the oldest confirmation before any error', () => {
    notify('error', 'Kaydedilemedi');
    for (let i = 0; i < 6; i += 1) notify('ok', `tamam ${i}`);

    // The error was the oldest note, and it is still here: ok notes do not push
    // an unread failure off the screen.
    expect(notes.some((note) => note.text === 'Kaydedilemedi')).toBe(true);
    expect(notes).toHaveLength(4);
    expect(notes.at(-1)!.text).toBe('tamam 5');
  });

  it('keeps every error when only confirmations overflow', () => {
    for (let i = 0; i < 3; i += 1) notify('error', `hata ${i}`);
    notify('ok', 'bir');
    notify('ok', 'iki');

    expect(notes.filter((note) => note.kind === 'error')).toHaveLength(3);
  });

  it('drops the oldest error only when nothing but errors is showing', () => {
    for (let i = 0; i < 5; i += 1) notify('error', `hata ${i}`);

    expect(notes.map((note) => note.text)).toEqual(['hata 1', 'hata 2', 'hata 3', 'hata 4']);
  });

  it('leaves no timer behind for a note that never showed', () => {
    for (let i = 0; i < 4; i += 1) notify('error', `hata ${i}`);
    notify('ok', 'görünmeyecek');

    expect(vi.getTimerCount()).toBe(0);
  });
});

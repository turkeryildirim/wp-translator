import { nextTick } from 'vue';

/** Replace `[start, end)` of `value` with `text`; `caret` lands right after it. */
export function insertAtCaret(
  value: string,
  start: number | null,
  end: number | null,
  text: string,
): { value: string; caret: number } {
  // No known caret (the field never had focus): append.
  const from = Math.min(Math.max(start ?? value.length, 0), value.length);
  const to = Math.min(Math.max(end ?? from, from), value.length);
  return { value: value.slice(0, from) + text + value.slice(to), caret: from + text.length };
}

/** The part of a text field this module touches (no DOM lib in the server's type check). */
interface Field {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  isConnected: boolean;
  focus: () => void;
  setSelectionRange: (start: number, end: number) => void;
}

const isField = (el: unknown): el is Field =>
  typeof el === 'object' && el !== null && 'setSelectionRange' in el && 'selectionStart' in el;

const activeElement = (): unknown =>
  (globalThis as { document?: { activeElement?: unknown } }).document?.activeElement;

interface Remembered {
  start: number;
  end: number;
}

/**
 * Tracks which translation field was focused last and where its caret was, so a
 * click on a marker (which takes focus away first) can still insert at the caret.
 * `primary` is the field that receives text when no field has had focus.
 */
export function useCaretTarget<K extends string>(primary: K) {
  const fields = new Map<K, Field>();
  const carets = new Map<K, Remembered>();
  let last: K | null = null;

  /** Template ref function: `:ref="bind('one')"`. */
  const bind = (key: K) => (el: unknown): void => {
    if (isField(el)) fields.set(key, el);
    else fields.delete(key);
  };

  /** Call on focus, blur, select and keyup: remembers the field and its caret. */
  const remember = (key: K): void => {
    const el = fields.get(key);
    if (!el) return;
    last = key;
    carets.set(key, { start: el.selectionStart ?? el.value.length, end: el.selectionEnd ?? el.value.length });
  };

  /** Forget everything, e.g. when another row is opened. */
  const reset = (): void => {
    last = null;
    carets.clear();
  };

  /**
   * Insert `text` into the last focused field (or the primary one), through the
   * reactive model: `read` gives a field's current value, `write` stores the new
   * one. The field is then focused with the caret after the text.
   */
  async function insert(
    text: string,
    read: (key: K) => string,
    write: (key: K, value: string) => void,
  ): Promise<void> {
    let key = last ?? primary;
    let el = fields.get(key);
    if (!el?.isConnected) {
      key = primary;
      el = fields.get(key);
    }
    // With focus kept (a marker's mousedown is prevented), the live selection is the truth.
    if (el && el === activeElement()) remember(key);
    const value = read(key);
    const at = key === last ? carets.get(key) : undefined;
    const result = insertAtCaret(value, at?.start ?? null, at?.end ?? null, text);
    write(key, result.value);
    last = key;
    carets.set(key, { start: result.caret, end: result.caret });
    await nextTick();
    const target = fields.get(key);
    if (!target) return;
    target.focus();
    target.setSelectionRange(result.caret, result.caret);
  }

  return { bind, remember, reset, insert };
}

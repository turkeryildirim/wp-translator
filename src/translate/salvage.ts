import type { ResponseItem } from './types.ts';

/** Where one element of the reply begins: its id, then the translation's opening quote. */
const ROW_START = /\{\s*"i"\s*:\s*(\d+)\s*,\s*"t"\s*:\s*"/g;
const PLURAL_START = /"\s*,\s*"tp"\s*:\s*"/g;
/** A key other than the ones asked for: where the text ends can no longer be told. */
const OTHER_KEY = /"\s*,\s*"[a-zA-Z_]+"\s*:/;
/** Another element, too damaged for `ROW_START`, swallowed by the one before it. */
const SWALLOWED_ROW = /\{\s*["'“”]?(?:i|t|tp)["'“”]?\s*:/;

/**
 * The elements that can still be read in a reply that is not valid JSON.
 *
 * The usual damage is one text whose own quotes were not escaped
 * (`"t":""Blok" bağlantıyı kapatır."`), which makes the whole array unreadable.
 * Every element starts the same way, so each is read on its own and stray quotes
 * are escaped. An element that is cut off or holds anything unexpected is left
 * out, never guessed at.
 */
export function salvageItems(text: string): ResponseItem[] {
  const starts = [...text.matchAll(ROW_START)];
  const items: ResponseItem[] = [];

  starts.forEach((start, n) => {
    const last = n === starts.length - 1;
    const segment = text.slice(start.index, last ? text.length : starts[n + 1]!.index);
    // The element must be closed and followed by the next one, or by the end of the array.
    const closed = (last ? /^([\s\S]*?\})\s*\][^"]*$/ : /^([\s\S]*\})\s*,?\s*$/).exec(segment);
    if (!closed) return;
    const body = /^([\s\S]*)"\s*\}$/.exec(closed[1]!.slice(start[0].length));
    if (!body) return;

    const halves = body[1]!.split(PLURAL_START);
    if (halves.length > 2 || halves.some((half) => OTHER_KEY.test(half) || SWALLOWED_ROW.test(half))) return;
    const [t, tp] = halves.map(readText);
    if (t === undefined || (halves.length === 2 && tp === undefined)) return;
    items.push({ i: Number(start[1]), t, ...(tp !== undefined ? { tp } : {}) });
  });

  return items;
}

/** The inside of a JSON string, with quotes and control characters that should have been escaped. */
function readText(raw: string): string | undefined {
  const escaped = raw
    .replace(/\\[\s\S]|"/g, (part) => (part === '"' ? '\\"' : part))
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  try {
    return JSON.parse(`"${escaped}"`) as string;
  } catch {
    return undefined;
  }
}

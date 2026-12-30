/**
 * An error that knows which HTTP status it stands for.
 *
 * Thrown by the review and project functions so the HTTP layer can answer 404 for
 * a missing row and 400 for bad input without matching on message text.
 */
export class HttpError extends Error {
  status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
  }
}

export const notFound = (message: string): HttpError => new HttpError(404, message);
export const badRequest = (message: string): HttpError => new HttpError(400, message);
export const conflict = (message: string): HttpError => new HttpError(409, message);

/**
 * Errors from code that predates `HttpError`, recognised by their wording so a
 * missing row is still a 404 there.
 */
const MISSING = /^No (?:translation unit|project) with id \d+/;

/** The status an error should be answered with. Anything unrecognised is a 500. */
export function statusOf(error: unknown): number {
  if (error instanceof HttpError) return error.status;
  if (error instanceof Error && MISSING.test(error.message)) return 404;
  return 500;
}

/** SQLite refuses a statement with more host parameters than this. */
export const SQLITE_VARIABLE_BATCH = 900;

/** `items` in consecutive slices of at most `size`, for `IN (…)` lists. */
export function inBatches<T>(items: readonly T[], size = SQLITE_VARIABLE_BATCH): T[][] {
  const batches: T[][] = [];
  for (let at = 0; at < items.length; at += size) batches.push(items.slice(at, at + size));
  return batches;
}

/** The model could not be asked, as opposed to anything else going wrong. */
export class ModelError extends Error {
  engine: string;
  model: string | null;
  reason: string;

  constructor(message: string, engine: string, model: string | null, reason: string) {
    super(message);
    this.engine = engine;
    this.model = model;
    this.reason = reason;
  }
}

const logged = new WeakSet<object>();

/** Mark an error as already written to `system_logs`, so a caller up the stack does not repeat it. */
export function markLogged<T>(error: T): T {
  if (typeof error === 'object' && error !== null) logged.add(error);
  return error;
}

export const isLogged = (error: unknown): boolean =>
  typeof error === 'object' && error !== null && logged.has(error);

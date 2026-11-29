import type { ChildProcess } from 'node:child_process';

/** How long a child gets to leave after SIGTERM before it is killed outright. */
export const KILL_GRACE_MS = 5_000;

/**
 * Ask a child to stop and make sure it does.
 *
 * SIGTERM alone leaks a child that ignores it, and an agent CLI mid-request
 * often does. After a short grace period SIGKILL follows, unless the child has
 * gone by then.
 */
export function terminate(child: ChildProcess, graceMs: number = KILL_GRACE_MS): void {
  child.kill('SIGTERM');
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, graceMs);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

/** The error `spawn({ signal })` used to raise on abort; callers recognise it by `name`. */
export function abortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  (error as Error & { code?: string }).code = 'ABORT_ERR';
  return error;
}

/**
 * Stop `child` through `terminate` (SIGTERM, then SIGKILL after the grace) when
 * `signal` aborts, and report it through `onAbort`.
 *
 * `spawn({ signal })` sends SIGTERM only, so a CLI that ignores it would
 * outlive a user Stop or an app quit. The listener removes itself once the
 * child has gone.
 */
export function terminateOnAbort(
  child: ChildProcess,
  signal: AbortSignal | undefined,
  graceMs: number | undefined,
  onAbort: (error: Error) => void,
): void {
  if (!signal) return;
  const abort = (): void => {
    terminate(child, graceMs);
    onAbort(abortError());
  };
  if (signal.aborted) {
    queueMicrotask(abort);
    return;
  }
  signal.addEventListener('abort', abort, { once: true });
  const release = (): void => signal.removeEventListener('abort', abort);
  child.once('close', release);
  child.once('error', release);
}

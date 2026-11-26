/**
 * Sequencing for requests that may answer out of order. Take a ticket before
 * the request; only the reply holding the newest ticket may touch the screen.
 */
export interface Ticket {
  /** Start a new request; every older one becomes stale. */
  next(): number;
  isCurrent(mine: number): boolean;
}

export function createTicket(): Ticket {
  let latest = 0;
  return {
    next: () => (latest += 1),
    isCurrent: (mine) => mine === latest,
  };
}

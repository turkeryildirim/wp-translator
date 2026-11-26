/**
 * Whether the quality checks refuse a unit. `blocked` is the stored flag the
 * queue filters on; `failures` is what the checks said about the stored text.
 * Either one means blocked, and every screen must agree on that.
 */
export const isBlocked = (unit: { blocked: number; failures: readonly unknown[] }): boolean =>
  unit.blocked === 1 || unit.failures.length > 0;

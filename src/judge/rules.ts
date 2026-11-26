/**
 * Which quality rules may settle a submission without a model.
 *
 * An OBJECTIVE rule states a fact that is true of the strings alone: a
 * placeholder is missing, markup differs, a plural form is absent. Nobody
 * disagrees about those, so a failure is enough to reject locally.
 *
 * Every other rule is a HEURISTIC — a guess about Turkish style or brand
 * spelling that is sometimes wrong. Heuristics are therefore opt-out by default:
 * a rule id that is not listed here (new ones will be added later) is
 * heuristic, so a new rule can never start rejecting other people's work on
 * its own. A heuristic failure goes to the model as evidence instead.
 */
const OBJECTIVE_RULES: ReadonlySet<string> = new Set([
  'empty',
  'printf-placeholders',
  'brace-placeholders',
  'html-tags',
  'plural-missing',
  'leading-whitespace',
  'trailing-whitespace',
]);

export const isObjectiveRule = (rule: string): boolean => OBJECTIVE_RULES.has(rule);

/** Splits failures into those that decide and those that are only evidence. */
export function partitionFailures<T extends { rule: string }>(
  failures: readonly T[],
): { objective: T[]; heuristic: T[] } {
  const objective: T[] = [];
  const heuristic: T[] = [];
  for (const failure of failures) (isObjectiveRule(failure.rule) ? objective : heuristic).push(failure);
  return { objective, heuristic };
}

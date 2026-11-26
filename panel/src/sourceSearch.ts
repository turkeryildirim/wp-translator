/** The fields of a trusted source the search box looks at. */
export interface SearchableSource {
  label: string | null;
  projectPath: string;
  translateUrl: string;
}

/** The name the list shows for a source: its label, or the project path when it has none. */
export const sourceDisplayName = (source: SearchableSource): string =>
  source.label?.trim() || source.projectPath;

/**
 * Whether a source matches the search box: the display name, the project path
 * or the URL contains the text, ignoring case. An empty query matches everything.
 */
export function matchesSourceQuery(source: SearchableSource, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [sourceDisplayName(source), source.label ?? '', source.projectPath, source.translateUrl].some(
    (field) => field.toLowerCase().includes(q),
  );
}

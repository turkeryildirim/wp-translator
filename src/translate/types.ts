import type { Term } from '../glossary/terminology.ts';

/** One string handed to the model, as it appears in the JSON payload. */
export interface RequestItem {
  /** Opaque id. Results are matched back by this and never by position. */
  i: number;
  /** Source string. */
  s: string;
  /** `msgctxt`, where the catalogue has one. */
  c?: string;
  /** English plural form, where the string has one. */
  p?: string;
  /** The developer's note for translators (`#.` comment), capped; omitted when there is none. */
  n?: string;
  /** Correction requests only: the refused translation, its plural, and what the checks said. */
  wrong?: string;
  wrongPlural?: string;
  why?: string;
}

/** One translation coming back. */
export interface ResponseItem {
  i: number;
  t: string;
  /** Plural translation, where `p` was given. */
  tp?: string;
}

/**
 * The tool answered, but not (fully) readably: `items` holds what could be read.
 * Unlike a tool that failed, asking again for the rest is worthwhile.
 */
export class UnreadableReply extends Error {
  readonly items: readonly ResponseItem[];

  constructor(message: string, items: readonly ResponseItem[] = []) {
    super(message);
    this.items = items;
  }
}

export interface TranslationContext {
  /** The general style guide plus any per-tag rules. */
  styleGuide: string;
  /** Glossary terms appearing in this batch. */
  terms: readonly Term[];
  /** The items carry a refused translation (`wrong`, `why`) to be corrected. */
  correcting?: boolean;
  project?: {
    name?: string;
    /** plugin, theme, … from `projects.family`. */
    family?: string;
    description?: string;
    readme?: string;
  };
}

export interface TranslationRequest {
  items: readonly RequestItem[];
  context: TranslationContext;
}

/**
 * A translation provider. The interface exists so the model choice lives in
 * opencode's configuration rather than in this codebase.
 */
export interface TranslationProvider {
  readonly name: string;
  translate(request: TranslationRequest, signal?: AbortSignal): Promise<ResponseItem[]>;
}

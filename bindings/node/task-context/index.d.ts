export interface TaskContextSource {
  /** Stable identity, including revision for mutable resources. */
  id: string;
  kind: "user" | "assistant" | "memory" | "file" | "summary" | "decision";
  text: string;
  label?: string;
  /** Require at least one excerpt unless explicitly deselected. */
  required?: boolean;
  /** Keep the complete text or omit it. If required, insufficient space throws RangeError. */
  whole?: boolean;
  /** Higher values rank ahead of lexical matches at the same required level. */
  priority?: number;
}

export type TaskContextExcerpt = Pick<
  TaskContextSource,
  "id" | "kind" | "label" | "text"
>;

export interface TaskContextResult {
  /** JSON array of excerpts, or an empty string if nothing fit. */
  text: string;
  /** Detached snapshots in source order. A partial passage uses an ellipsis. */
  sources: TaskContextExcerpt[];
  /** Count of eligible sources omitted for lack of space. */
  omitted: number;
}

export interface TaskContextOptions {
  query: string;
  /** Pre-authorized by the host and ordered from oldest to newest. */
  sources: readonly TaskContextSource[];
  /** UTF-16 length of returned text, including JSON escaping and labels. */
  maxChars: number;
  /** Allow only these candidate source IDs. Unknown IDs are rejected. */
  includeIds?: readonly string[];
  /** Deselect sources, taking precedence over includeIds and required. */
  excludeIds?: readonly string[];
}

export function buildTaskContext(
  options: TaskContextOptions,
): TaskContextResult;

/** Filter an already trusted snapshot without retrieving new content. */
export function restrictTaskContext(
  context: TaskContextResult,
  authorizedIds: readonly string[],
): TaskContextResult;

export type TaskContextHighlight = TaskContextExcerpt & {
  kind: "user";
  category: "preference" | "decision" | "todo";
};

/** Priority hint on an already extracted user excerpt, never proof of a change. */
export function isContextCorrection(text: string): boolean;

/**
 * Last active suggestion per user source after field updates, withdrawals
 * and task closures. Never saves or grants permissions automatically.
 */
export function extractContextHighlights(options: {
  sources: readonly TaskContextSource[];
  maxItems?: number;
  previous?: readonly TaskContextHighlight[];
  /** Required with previous. Covers both retained and newly authorized IDs. */
  authorizedIds?: readonly string[];
}): TaskContextHighlight[];

/**
 * Incremental user excerpts in source order, with space for early constraints
 * and open work. Explicit field changes are scoped to the supplied sources.
 * Edits are temporary projections for automatic recall, never storage writes.
 */
export function summarizeUserContext(options: {
  sources: readonly TaskContextSource[];
  maxItems?: number;
  previous?: readonly TaskContextHighlight[];
  /** When restoring, reauthorize both retained and new sources. */
  authorizedIds?: readonly string[];
}): {
  highlights: TaskContextHighlight[];
  /** New user text after removing superseded sentences. Empty means skip. */
  edits: Array<{ id: string; text: string }>;
};

/** UTF-16 offsets into the original source. Keys may contain private text. */
export type UserContextChange = { id: string; key: string } & (
  | { action: "remove" }
  | {
      action: "set";
      category: TaskContextHighlight["category"];
      start: number;
      end: number;
    }
);

/**
 * Apply in source order within one authorized conversation. Replace by key on
 * set, erase on remove. Re-read authorized source slices before presentation.
 */
export function userContextChanges(options: {
  sources: readonly TaskContextSource[];
  authorizedIds?: readonly string[];
}): UserContextChange[];

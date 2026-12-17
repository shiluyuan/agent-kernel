export interface RecallMemory {
  id: string;
  createdAt: string;
  content: string;
  confidence?: "confirmed" | "tentative";
  learning?: { always?: boolean; hints?: readonly string[] } | null;
}
export function reviewPreferences(query: string): boolean;
/** Supply only active, authorized records. Add each unique record once. */
export function recallRanker<T extends RecallMemory = RecallMemory>(
  query: string,
  limit: number,
): {
  add(page: readonly T[]): void;
  finish(): { memories: T[]; relevance: Map<string, number> };
};
export function isMemoryCandidate(
  content: string,
  correction?: boolean,
): boolean;

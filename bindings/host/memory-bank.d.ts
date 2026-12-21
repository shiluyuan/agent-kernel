import type { openAgentTurns, AgentTurnScope } from "./agent-turns.js";
import type { RecallMemory } from "./recall.js";
export type MemoryUpdate =
  | { action: "forget"; key: string }
  | {
      action: "remember" | "correct";
      key: string;
      content: string;
      hints?: readonly string[];
      expiresAt?: string;
    };
export interface MemorySnapshot {
  revision: number;
  items: RecallMemory[];
}
export function memoryBank(
  store: ReturnType<typeof openAgentTurns>,
  scope: AgentTurnScope,
  options?: {
    embedding?: { model: string; embed: (text: string) => Promise<number[]> };
    now?: () => number;
  },
): {
  list(): MemorySnapshot;
  change(revision: number, input: MemoryUpdate): Promise<MemorySnapshot>;
  recall(
    query: string,
    limit?: number,
  ): Promise<(RecallMemory & { score: number })[]>;
};

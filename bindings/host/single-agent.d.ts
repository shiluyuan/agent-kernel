import type {
  ContextOptions,
  createSessionContext,
  Execution,
  SessionContext,
} from "@shiluyuan/agent-kernel-client";
export type SingleScope = { sessionId: string; revision: number };
export type SingleOutcome =
  "succeeded" | "cancelled" | "interrupted" | "failed";
export type SingleTurn = {
  id: string;
  input: string;
  answer: string | null;
  at: string;
  status: SingleOutcome | "running";
};
export type SingleAction =
  | { type: "new" }
  | { type: "switch" | "forget"; id: string }
  | { type: "fork"; id: string; position: "before" | "after" }
  | { type: "remember"; id: string; content: string };
export type SingleSnapshot = SingleScope & {
  sessions: { id: string; title: string }[];
  memories: { id: string; content: string; createdAt: string }[];
  turns: SingleTurn[];
  retryAt: number | null;
  activeRequest: string | null;
};
export function openSingleAgent(options: {
  filename: string;
  identity: string;
  createSessionContext: typeof createSessionContext;
}): {
  snapshot(): SingleSnapshot;
  page(
    scope: SingleScope,
    before?: string,
    limit?: number,
  ): { turns: SingleTurn[]; before: string | null };
  change(scope: SingleScope, action: SingleAction): SingleSnapshot;
  begin(
    scope: SingleScope,
    request: string,
    input: string,
  ): { id: string; created: boolean };
  prepare(
    id: string,
    spec: Execution,
    options?: Omit<ContextOptions, "memoryKeys"> & {
      tokenBudget?: {
        limit: number;
        reserve?: number;
        count: (execution: Execution) => number;
      };
    },
  ): Promise<
    Awaited<ReturnType<SessionContext["prepare"]>> & {
      stats: { inputTokens?: number; reservedTokens?: number };
    }
  >;
  finish(id: string, status: "succeeded", answer: string): void;
  finish(id: string, status: Exclude<SingleOutcome, "succeeded">): void;
  deferUntil(deadline: number): void;
  close(): void;
};

export class TurnConflict extends Error {}
export interface AgentTurnScope {
  ownerId: string;
  agentId: string;
  threadId: string;
  provider: string;
}
export type TurnOperation =
  | "read"
  | "write"
  | "record"
  | "answer"
  | "present"
  | "resolve"
  | "claim"
  | "execute"
  | "reconcile"
  | "continue";
export type TurnJob = {
  id: string;
  kind: "interrupt" | "tool";
  name?: string;
  input?: unknown;
  prompt?: string;
  reason?: string;
  schema?: unknown;
  expiresAt?: string;
  denied?: boolean;
  claimed?: boolean;
};
export type TurnReply =
  | {
      kind: "tool";
      id: string;
      status: "resolved" | "denied" | "failed" | "cancelled" | "timeout";
      claim?: string;
      content?: string | readonly unknown[];
    }
  | {
      kind: "interrupt";
      id: string;
      status: "resolved" | "cancelled";
      payload?: unknown;
    };
export type ReceiptQuery =
  | {
      kind: "tool";
      runId: string;
      toolCallId: string;
      name: string;
      claim: string;
    }
  | { kind: "continuation"; runId: string; nextRunId: string };
export interface RecordedTurn {
  events: readonly object[];
  messages: readonly object[];
  state?: unknown;
  baseVersion?: number;
}
export type AgentReceipt =
  | {
      kind: "tool";
      id: string;
      claim: string;
      status: "resolved" | "failed";
      content?: string | readonly unknown[];
    }
  | { kind: "continuation"; turn: RecordedTurn };
export interface AgentTurnsOptions {
  /** Only for read-only receipt checks. External writes are never retried. */
  receiptPolicy?: {
    /** Per lookup, 1..60000, default 5000. */
    timeoutMs?: number;
    /** Includes the first read, 1..5, default 2. */
    maxAttempts?: number;
    /** Exponential base, 1..5000, default 200. */
    backoffMs?: number;
  };
  lookupReceipt?: (
    scope: AgentTurnScope,
    query: ReceiptQuery,
    signal?: AbortSignal,
  ) => Promise<AgentReceipt | null>;
  filename: string;
  key: Uint8Array;
  now?: () => number;
  warn?: (code: string) => void;
  authorize: (
    scope: AgentTurnScope,
    operation: TurnOperation,
    job?: TurnJob,
  ) => boolean;
  validate: (job: TurnJob, answer: TurnReply, scope: AgentTurnScope) => boolean;
  validateState: (value: unknown, scope: AgentTurnScope) => boolean;
}
export interface TurnView {
  runId: string;
  closed: boolean;
  pending: TurnJob[];
}
export interface SharedValue {
  version: number;
  value: unknown;
}
export function openAgentTurns(options: AgentTurnsOptions): {
  checkpoint<T = unknown>(
    scope: AgentTurnScope,
    name: string,
  ): { revision: number; value: T | null };
  commitCheckpoint<T>(
    scope: AgentTurnScope,
    name: string,
    expected: number,
    change: (previous: T | null) => T,
  ): { revision: number; value: T };
  executeTool(
    scope: AgentTurnScope,
    runId: string,
    toolCallId: string,
    execute: (
      ticket: { id: string; name: string; claim: string; input: unknown },
      signal?: AbortSignal,
    ) => Promise<string | readonly unknown[]>,
    signal?: AbortSignal,
  ): Promise<"settled" | "unknown">;
  reconcile(
    scope: AgentTurnScope,
    runId: string,
    options?: { toolCallId?: string; signal?: AbortSignal },
  ): Promise<"settled" | "unknown">;
  loadState(scope: AgentTurnScope): SharedValue;
  saveState(
    scope: AgentTurnScope,
    version: number,
    value: unknown,
  ): SharedValue;
  record(
    scope: AgentTurnScope,
    turn: {
      events: readonly object[];
      messages: readonly object[];
      state?: unknown;
      baseVersion?: number;
    },
  ): TurnView;
  pending(scope: AgentTurnScope, runId: string): TurnView;
  claim(
    scope: AgentTurnScope,
    runId: string,
    toolCallId: string,
  ): { id: string; name: string; input: unknown; claim: string };
  answer(scope: AgentTurnScope, runId: string, value: TurnReply): TurnView;
  prepare(
    scope: AgentTurnScope,
    runId: string,
    nextRunId: string,
    expectedVersion: number,
  ): {
    fresh: boolean;
    input: {
      threadId: string;
      runId: string;
      protocolVersion: "1.0";
      state: unknown;
      messages: object[];
      resume?: object[];
    };
  };
  close(): void;
};

export type AgentDispatchContext = Readonly<AgentTurnScope & { runId: string }>;
export type AgentDispatchStatus =
  "started" | "succeeded" | "cancelled" | "failed" | "blocked";
export function createAgentPipeline(options: {
  authorize: (context: AgentDispatchContext) => boolean | Promise<boolean>;
  middleware?: readonly ((
    context: AgentDispatchContext,
    next: () => Promise<void>,
  ) => Promise<void>)[];
  observe?: (
    context: AgentDispatchContext,
    status: AgentDispatchStatus,
  ) => void | Promise<void>;
}): <T>(
  scope: AgentTurnScope,
  runId: string,
  execute: (signal: AbortSignal) => Promise<T>,
  signal?: AbortSignal,
) => Promise<T>;

import type { Execution } from "./index.js";

export interface ContextScope {
  tenantId: string;
  subjectId: string;
  sessionId: string;
  workspaceRef: string;
  policyRef: string;
  botRef?: string;
  agentRef?: string;
}

export interface ContextTurn {
  id: string;
  user: string;
  assistant: string;
  agentId?: string;
}

export interface ContextSnapshot {
  version: 1;
  scope: ContextScope;
  turns: ContextTurn[];
  memories: { key: string; text: string }[];
}

export interface ContextOptions {
  /** UTF-8 bytes of JSON.stringify(history), including brackets. */
  maxBytes?: number;
  maxMessages?: number;
  memoryKeys?: readonly string[];
  /** UTF-8 bytes of JSON.stringify(summary), including quotes. */
  summaryBytes?: number;
  signal?: AbortSignal;
  summarize?: (args: {
    turns: readonly Readonly<ContextTurn>[];
    maxBytes: number;
    signal?: AbortSignal;
  }) => string | Promise<string>;
}

export interface ContextStats {
  bytes: number;
  messages: number;
  keptTurns: number;
  summarizedTurns: number;
  omittedTurns: number;
  memories: number;
}

export interface SessionContext {
  readonly scope: Readonly<ContextScope>;
  append(turn: ContextTurn): boolean;
  remember(key: string, value: string): void;
  forget(key: string): boolean;
  fork(
    sessionId: string,
    options?: { throughTurnId?: string | null; copyMemory?: boolean },
  ): SessionContext;
  snapshot(): ContextSnapshot;
  prepare(
    spec: Execution,
    options?: ContextOptions,
  ): Promise<{
    execution: Execution & { history: NonNullable<Execution["history"]> };
    stats: ContextStats;
  }>;
}

export function createSessionContext(
  scope: ContextScope,
  snapshot?: ContextSnapshot,
): SessionContext;

/** Structural subset of node:sqlite DatabaseSync. The caller owns the connection. */
export interface ContextDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    get(...args: (string | number)[]): unknown;
    run(...args: (string | number)[]): { changes: number | bigint };
  };
}

export interface ContextPage {
  /** Exclusive ordinal for the next (older) page, or undefined at the beginning. */
  nextBefore?: number;
  turns: ContextTurn[];
  totalTurns: number;
  revision: number;
}

export interface StoredContextOptions extends Omit<ContextOptions, "summarize"> {
  expectedRevision?: number;
  incrementalSummary?: {
    /** Change this key when the model, prompt, or summary policy changes. */
    key: string;
    summarize: (args: {
      previous?: string;
      turns: readonly Readonly<ContextTurn>[];
      maxBytes: number;
      signal?: AbortSignal;
    }) => string | Promise<string>;
  };
}

export interface ContextStore {
  loadPage(scope: ContextScope, options?: {
    before?: number;
    limit?: number;
    expectedRevision?: number;
  }): ContextPage | undefined;
  /** A duplicate with identical content returns the unchanged revision. */
  append(scope: ContextScope, turn: ContextTurn, expectedRevision?: number): number;
  prepare(
    scope: ContextScope, spec: Execution, options?: StoredContextOptions,
  ): Promise<Awaited<ReturnType<SessionContext["prepare"]>> | undefined>;
  load(
    scope: ContextScope,
  ): { context: SessionContext; revision: number } | undefined;
  save(context: SessionContext, expectedRevision?: number): number;
}

export function createContextStore(db: ContextDatabase): ContextStore;

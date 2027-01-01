import type { IncomingMessage, ServerResponse } from "node:http";
import type {
  Execution,
  HostToolReply,
  KernelClient,
  KernelClientOptions,
  RuntimeEvent,
  ToolRequest,
} from "@shiluyuan/agent-kernel-client";
export {
  extensionCapabilities,
  requireCapabilities,
  resolveCapabilities,
} from "./capabilities.js";
export type {
  CapabilityInput,
  CapabilityIssue,
  CapabilityItem,
  CapabilityKind,
  CapabilityRef,
  CapabilityReport,
  CapabilityScope,
} from "./capabilities.js";

type MaybePromise<T> = T | Promise<T>;

/** Determine the owner from trusted authentication on every request. */
export interface SessionScope {
  readonly ownerId: string;
  readonly sessionId: string;
}

export interface RunLease extends SessionScope {
  readonly runId: string;
  readonly executionId: string;
  readonly epoch: string;
}

export type TerminalStatus =
  "succeeded" | "failed" | "cancelled" | "canceled" | "interrupted" | "timed_out" | "unknown";
export type RunStatus = "running" | TerminalStatus;

export interface EventDraft {
  type: string;
  data: Record<string, unknown>;
}
export interface HostEvent extends EventDraft {
  version: 1;
  id: string;
  sessionId: string;
  runId: string;
  sequence: number;
  createdAt: string;
}

export interface HistoryOptions {
  /** Last consumed public sequence. Starts at zero and excludes the cursor. */
  after?: number;
  /** 1 to 10,000. Defaults to 500. */
  limit?: number;
}
export interface SessionInfo<Active = { runId: string }> {
  sessionId: string;
  title: string;
  cursor: number;
  active: Active | null;
}
export interface HistoryPage {
  events: HostEvent[];
  cursor: number;
  nextCursor: string;
  hasMore: boolean;
  active: { runId: string } | null;
}

export type KnownToolStatus = Exclude<HostToolReply["status"], "unknown">;
export interface ToolResult extends HostToolReply {}
export interface ToolReceipt {
  status: "pending" | ToolResult["status"];
  result?: unknown;
}
export type InvokeTool = (
  call: ToolRequest,
  signal: AbortSignal,
  lease: RunLease,
  receiptKey?: string,
) => MaybePromise<ToolResult>;

export interface ToolStore {
  claimTool(
    lease: RunLease,
    call: Pick<ToolRequest, "operationId" | "tool" | "input"> & Partial<ToolRequest>,
  ): Promise<{ claimed: true; status: "pending" } | ({ claimed: false } & ToolReceipt)>;
  settleTool(
    lease: RunLease,
    operationId: string,
    status: ToolResult["status"],
    result?: unknown,
  ): Promise<boolean>;
  /** Record an independently verified outcome for an unknown operation. */
  reconcileTool(
    lease: RunLease,
    operationId: string,
    status: KnownToolStatus,
    result?: unknown,
  ): Promise<boolean>;
  toolReceipt(lease: RunLease, operationId: string): Promise<ToolReceipt | null>;
}

export function createToolHandler(
  store: Pick<ToolStore, "claimTool" | "settleTool">,
  lease: RunLease,
  invoke?: InvokeTool,
): (call: ToolRequest, signal: AbortSignal) => Promise<ToolResult>;

/** Direct store consumers supply their own JSON event payloads. */
export interface StoreEvent {
  type: string;
  data?: unknown;
  runId?: string | null;
  createdAt?: string;
}
export type OutboxStatus = "pending" | "claimed" | "delivered";
export interface OutboxRow {
  outbox_id: string;
  owner_id: string;
  session_id: string;
  seq: number;
  topic: string;
  payload: string;
  status: OutboxStatus;
  attempts: number;
  available_at: number;
  claimed_by: string | null;
  claimed_at: number | null;
  created_at: number;
}
export interface OutboxStore {
  pending(limit?: number): Promise<OutboxRow[]>;
  claim(
    workerId: string,
    limit?: number,
  ): Promise<Array<OutboxRow & { status: "claimed"; claimed_by: string }>>;
  acknowledge(workerId: string, outboxId: string): Promise<boolean>;
  fail(workerId: string, outboxId: string, retryAfterMs?: number): Promise<boolean>;
  read(outboxId: string): Promise<OutboxRow | undefined>;
}
export interface WorkspaceHostStore extends HostStore {
  readonly results: import("./results.js").ResultsStore;
  readonly memories: import("./workspace-context.js").WorkspaceMemoryStore;
  readonly supervisor: import("./supervisor.js").SupervisorStore;
  readonly workspace: import("./workspace-store.js").WorkspaceStore;
}
export interface HostStore extends ToolStore {
  /** Durable event delivery projection, fenced by worker identity. */
  readonly outbox: OutboxStore;
  /** Durable, lease-fenced native identity verification. Required for native resume. */
  readonly scopedNativeResume?: true;
  /** Persist the admitting Host's TTL and use it in relative recovery sweeps. */
  readonly perLeaseExpiry?: true;
  begin(
    request: RunLease & {
      clientRequestId: string;
      input: string | object;
      title?: string;
      actorId?: string;
      questionId?: string;
      /** Duration in ms for this lease only. Omit to use the recovery caller's TTL. */
      leaseMs?: number;
      nativeResume?: { fingerprint: string; reset: boolean };
      events?: readonly StoreEvent[];
    },
  ): Promise<{
    created: boolean;
    lease: RunLease;
    nativeSessionId: string | null;
    status: RunStatus;
  }>;
  /** False denotes an identical replay. A conflicting source record rejects. */
  commit(
    lease: RunLease,
    fact: RuntimeEvent,
    events?: readonly StoreEvent[],
    close?: { status: TerminalStatus; nativeSessionId?: string | null },
  ): Promise<boolean>;
  finish(
    lease: RunLease,
    status: TerminalStatus,
    events?: readonly StoreEvent[],
    nativeSessionId?: string | null,
    /** Safe only before invoking client.start, including pool admission cancellation. */
    options?: { notStarted: boolean },
  ): Promise<boolean>;
  heartbeat(lease: RunLease): Promise<boolean>;
  /** Relative sweeps use each lease's TTL if available. 'before' forces a touched cutoff. */
  recover(
    options: ({ before: number; leaseMs?: never } | { leaseMs: number; before?: never }) & {
      event?: StoreEvent;
    },
  ): Promise<RunLease[]>;
  history(
    scope: SessionScope,
    options?: HistoryOptions,
  ): Promise<{
    events: (StoreEvent & { sequence: number })[];
    cursor: number;
    latest: number;
    active: RunLease | null;
  }>;
  sessions(ownerId: string): Promise<SessionInfo<RunLease>[]>;
  close(): Promise<void>;
}

/** Structural subset of pg.Pool. The application owns the pool. */
export interface PostgresPool {
  connect(): Promise<{
    query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
    release(error?: Error): void;
  }>;
}
export function openSqliteStore(filename?: string): Promise<WorkspaceHostStore>;
export function openPostgresStore(pool: PostgresPool): Promise<WorkspaceHostStore>;

export interface HostConfiguration {
  clientOptions: Omit<
    KernelClientOptions,
    "commitEvent" | "invokeTool" | "runtimeOwnerId" | "runtimeActorId" |
      "runtimeRevision" | "runtimeSpec" | "runtimeSignal"
  >;
  execution: Omit<
    Execution,
    "executionId" | "epoch" | "sessionId" | "runId" | "input" | "nativeSessionId"
  >;
  /** Resume the last successful, scope-verified native session. */
  resume?: boolean;
  /** Server-issued account or policy generation. Change on external identity changes. */
  resumeRevision?: string;
  /** Discard the native binding for this admission only. Requires resume: true. */
  resetNativeSession?: boolean;
}
export interface AgentHostOptions {
  store: HostStore;
  createClient(
    options: KernelClientOptions,
  ): MaybePromise<
    Partial<Pick<KernelClient, "steerAndWait">> &
      Pick<
        KernelClient,
        "start" | "completion" | "cancel" | "close" | "resolveApproval" | "answer"
      >
  >;
  configure(scope: SessionScope): MaybePromise<HostConfiguration | null | undefined>;
  /** Pure projection of authorized public fields. May run again during replay. */
  project?(fact: RuntimeEvent, lease: RunLease): readonly EventDraft[];
  invokeTool?: InvokeTool;
  supervisor?: import("./supervisor.js").WorkspaceSupervisor;
  /** 3,000 to 86,400,000 milliseconds. Defaults to 60,000. */
  leaseMs?: number;
  onError?(error: unknown): void;
}

export type ResolveRequest = {
  runId: string;
  requestId: string;
  clientRequestId: string;
} & (
  | { optionId: string; answers?: never }
  | { answers: Parameters<KernelClient["answer"]>[1]; optionId?: never }
);

export interface AgentHost {
  drain(): { active: number; starting: number };
  sessions(ownerId: string): Promise<SessionInfo[]>;
  history(scope: SessionScope, options?: HistoryOptions): Promise<HistoryPage>;
  pages(
    scope: SessionScope,
    options?: {
      after?: number;
      signal?: AbortSignal;
      interval?: number;
    },
  ): AsyncGenerator<HistoryPage, void, unknown>;
  start(
    scope: SessionScope,
    request: {
      input: string;
      clientRequestId: string;
    },
  ): Promise<{ runId: string; status: RunStatus; created: boolean }>;
  injectPrompt(
    scope: SessionScope,
    request: { runId: string; input: string; clientRequestId?: string },
  ): Promise<{ state: "deferred" | "accepted" | "applied" }>;
  cancel(scope: SessionScope, runId: string): Promise<{ requested: true }>;
  resolve(scope: SessionScope, request: ResolveRequest): ReturnType<KernelClient["answer"]>;
  /** Drain the host before closing the application-owned store. */
  close(): Promise<void>;
}
export function createAgentHost(options: AgentHostOptions): Promise<AgentHost>;
export function createHostApi(options: {
  host: AgentHost;
  authenticate(req: IncomingMessage): MaybePromise<string>;
  authorize?(
    scope: SessionScope,
    action: "history" | "run" | "cancel" | "resolve",
  ): MaybePromise<boolean>;
  backend: string;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void>;
export * from "./recall.js";
export * from "./single-agent.js";
export * from "./go-session.js";
export * from "./preferences.js";
export * from "./agent-turns.js";
export * from "./model-step.js";
export * from "./memory-bank.js";

export * from "./workspace-store.js";
export * from "./results.js";
export * from "./workspace-service.js";
export * from "./supervisor.js";
export * from "./workspace-context.js";
export * from "./event-archive.js";
export * from "./memory-provider.js";

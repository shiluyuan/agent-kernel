/** Managed Host v1, independent of Worker RPC. */
import type { Action, ManagedEvent, Receipt } from "./wire.generated.mjs";
export type { Action, ManagedEvent, Receipt, RunStatus, ServiceErrorCode } from "./wire.generated.mjs";

export interface ManagedOptions {
  /** Standalone Host executable. Defaults to AGENT_KERNEL_HOST or PATH. */
  binary?: string;
  /** Trusted SHA-256 digest. Use with an explicit path. */
  sha256?: string;
  /** SQLite file. Required for a deployment or durable reconnect. */
  db?: string;
  deployment?: string;
}

export interface Run {
  readonly sessionId: string;
  readonly runId: string;
  readonly created: boolean;
  /** Last sequence delivered to this client. */
  readonly cursor: number;
  /** Read strictly after a cursor. Stopping iteration does not cancel the run. */
  events(after?: number): AsyncIterableIterator<ManagedEvent>;
  result(): Promise<Receipt>;
  control(action: Action, commandId?: string): Promise<Record<string, unknown>>;
  /** Requests cancellation. Read result() to observe actual retirement. */
  cancel(commandId?: string): Promise<Record<string, unknown>>;
}

export type Callback = (
  args: Record<string, unknown>,
  context: { readonly signal: AbortSignal },
) => unknown | Promise<unknown>;

export interface Builder {
  tool(name: string, handler: Callback): this;
  hook(name: string, handler: Callback): this;
  build(): Promise<AgentApp>;
}

export class HostError extends Error {
  constructor(code: string, cursor?: number);
  readonly code: string;
  readonly cursor?: number;
}

export class AgentApp {
  private constructor();
  static builder(root: string, options?: ManagedOptions): Builder;
  static load(root: string, options?: ManagedOptions): Promise<AgentApp>;
  readonly appDigest: string;
  preview(): Promise<Record<string, unknown>>;
  check(): Promise<Record<string, unknown>>;
  quickstart(input: string, options?: { signal?: AbortSignal }): Promise<Receipt>;
  start(sessionId: string, request: {
    requestId: string;
    input: string;
    signal?: AbortSignal;
  }): Promise<Run>;
  /** Re-attach to a durable run without replaying any business input. */
  resume(sessionId: string, runId: string): Run;
  close(): Promise<void>;
}

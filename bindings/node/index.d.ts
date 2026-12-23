export type Backend =
  | "codex"
  | "claude"
  | "dsh"
  | "acp-v1"
  | "acp-v2"
  | "bridge-v1";
export interface Execution {
  executionId: string;
  epoch: string;
  sessionId: string;
  runId: string;
  backend: Backend;
  agentRef?: string;
  workspaceRef: string;
  policyRef: string;
  input: string;
  requiredCapabilities: string[];
  credentialRef?: string;
  systemPrompt?: string;
  promptValues?: Record<string, Record<string, string>>;
  model?: string;
  modeId?: string;
  skills?: string[];
  botRef?: string;
  extensions?: string[];
  extensionRevision?: number;
  attachments?: (
    | { kind: "text"; label: string; text: string }
    | {
        kind: "image";
        mediaType: "image/png" | "image/jpeg" | "image/webp";
        data: string;
      }
  )[];
  history?: { role: "user" | "assistant"; content: string; agentId?: string }[];
  nativeSessionId?: string;
  tools?: { name: string; transport: "mcp" | "callback" }[];
}
export interface RuntimeEvent {
  eventVersion: 1;
  executionId: string;
  epoch: string;
  sessionId: string;
  runId: string | null;
  scope: "run" | "session";
  runtimeSequence: string;
  type: string;
  data: Record<string, unknown>;
}
export interface ToolRequest {
  executionId: string;
  epoch: string;
  operationId: string;
  callId: string;
  tool: string;
  input: unknown;
}
export class KernelCloseTimeoutError extends Error {
  readonly executionId?: string;
  readonly epoch?: string;
  readonly committedThrough: string;
  readonly acknowledgedThrough: string;
}
export interface ExtensionScope {
  policyRef: string;
  workspaceRef: string;
}
export type ExtensionDefinition = { id: string; description: string } & (
  | { kind: "prompt"; parts: (string | {parameter: string})[] }
  | { kind: "tool"; inputSchema: Record<string, unknown> }
  | {
      kind: "mcp";
      server:
        | {
            type: "stdio";
            command: string;
            args?: string[];
            env?: Record<string, string>;
          }
        | {
            type: "http" | "sse";
            url: string;
            headers?: Record<string, string>;
          };
      tools: {
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      }[];
    }
  | {
      kind: "skill";
      path: string;
      instructionsOnly?: boolean;
      requiredTools?: string[];
    }
);
export type ExtensionChange =
  | { op: "put"; definition: ExtensionDefinition }
  | { op: "setEnabled"; id: string; enabled: boolean; stopActive?: boolean }
  | { op: "setBotDefaults"; botRef: string; extensions: string[] }
  | { op: "remove"; id: string };
export interface ExtensionItem {
  id: string;
  kind: "tool" | "mcp" | "skill" | "prompt";
  parameters?: string[];
  description: string;
  enabled: boolean;
  available: boolean;
  route?: "callback" | "host-mcp" | "mcp" | "native-skill" | "instructions" | "user-prompt";
  reason?: string;
  tools: string[];
  requiredTools: string[];
}
export interface KernelClient {
  getExtension(
    scope: ExtensionScope,
    id: string,
  ): Promise<{
    revision: number;
    enabled: boolean;
    definition: ExtensionDefinition;
  }>;
  listExtensions(
    query: ExtensionScope & { backend: Backend; agentRef?: string; botRef?: string; includePrompts?: boolean },
  ): Promise<{ revision: number; items: ExtensionItem[]; botDefaults?: string[] }>;
  applyExtension(
    scope: ExtensionScope,
    expectedRevision: number,
    change: ExtensionChange,
  ): Promise<{ revision: number }>;
  readonly pid: number;
  readonly completion: Promise<RuntimeEvent>;
  catalog(
    policyRef: string,
    workspaceRef: string,
  ): Promise<{
    backends: {
      backend: Backend;
      agentRef?: string;
      available: boolean;
      capabilities: string[];
      negotiatedAtStart: boolean;
    }[];
  }>;
  start(spec: Execution): Promise<unknown>;
  replay(after?: string): Promise<{ through: string }>;
  steerAndWait(
    expectedTurnId: string,
    input: string,
    clientRequestId: string,
  ): Promise<{ state: "accepted" | "rejected" | "unconfirmed" }>;
  steer(
    expectedTurnId: string,
    input: string,
    clientRequestId: string,
  ): Promise<{
    state: "submitted" | "accepted" | "rejected" | "unconfirmed";
  }>;
  cancel(
    scope?: "turn" | "session",
    clientRequestId?: string,
  ): Promise<{ state: "requested" | "already_closed" }>;
  answer(
    requestId: string,
    answers: Record<string, string | string[]>,
    clientRequestId?: string,
  ): Promise<{ accepted: true }>;
  resolveApproval(
    requestId: string,
    optionId: string,
    clientRequestId?: string,
  ): Promise<{ accepted: true }>;
  close(): Promise<void>;
}
export type RuntimeMode = "ephemeral" | "session" | "shared";
export interface RuntimePoolOptions {
  modes?: {
    codex?: RuntimeMode;
    dsh?: RuntimeMode;
    claude?: Exclude<RuntimeMode, "shared">;
  };
  maxWorkers?: number;
  maxActive?: number;
  maxPerOwner?: number;
  maxPerRuntime?: number;
  maxPending?: number;
  waitMs?: number;
  idleMs?: number;
  maxUses?: number;
}
export interface RuntimePool {
  stats(): {
    active: number;
    pending: number;
    workers: number;
    launched: number;
    reused: number;
    /** Worker exits with no clean OS status, including forced termination. */
    unconfirmedExits: number;
    closed: boolean;
    runtimes: Array<{
      engine: Backend;
      mode: RuntimeMode;
      active: number;
      uses: number;
      retiring: boolean;
    }>;
  };
  /** Stop accepting clients, reject waiting requests, drain active clients. */
  close(): Promise<void>;
}
export function createRuntimePool(options?: RuntimePoolOptions): RuntimePool;
export interface RuntimeProfileInput {
  ownerId: string;
  actorId?: string;
  revision?: string;
  backend: Backend;
  sessionId: string;
  agentRef?: string;
  workspaceRef: string;
  policyRef: string;
  credentialRef?: string;
  model?: string;
  modeId?: string;
  skills?: string[];
  botRef?: string;
  extensions?: string[];
  extensionRevision?: number;
  requiredCapabilities?: string[];
  tools?: { name: string; transport: "mcp" | "callback" }[];
}
export interface RuntimeProfileSpec {
  backend: Backend;
  sessionId: string;
  agentRef?: string;
  workspaceRef: string;
  policyRef: string;
  credentialRef?: string;
  model?: string;
  modeId?: string;
  skills: string[];
  botRef?: string;
  extensions: string[];
  extensionRevision?: number;
  requiredCapabilities: string[];
  tools?: { name: string; transport: "mcp" | "callback" }[];
}
export interface RuntimeProfile {
  readonly kind: "agent-kernel.runtime-profile";
  readonly version: 1;
  readonly ownerId: string;
  readonly actorId?: string;
  readonly revision?: string;
  readonly runtimeSpec: RuntimeProfileSpec;
  forSession(sessionId: string): RuntimeProfile;
}
export function createRuntimeProfile(input: RuntimeProfileInput): RuntimeProfile;
export function runtimeProfileOptions(profile: RuntimeProfile): {
  runtimeOwnerId: string;
  runtimeActorId?: string;
  runtimeRevision?: string;
  runtimeSpec: RuntimeProfileSpec;
};

export interface KernelClientOptions {
  /** The trusted Agent Host fills in the runtime scope and spec for each lease. */
  runtimePool?: RuntimePool;
  runtimeProfile?: RuntimeProfile;
  runtimeOwnerId?: string;
  runtimeActorId?: string;
  runtimeRevision?: string;
  runtimeSignal?: AbortSignal;
  runtimeSpec?: Omit<
    Execution,
    "executionId" | "runId" | "epoch" | "input" | "nativeSessionId"
  >;
  binary: string;
  config: string;
  commitEvent: (event: RuntimeEvent, signal: AbortSignal) => unknown;
  invokeTool?: (req: ToolRequest, signal: AbortSignal) => unknown;
  /** Optional per-tool host deadline. Cancellation cannot guarantee rollback. */
  toolTimeoutMs?: number;
  env?: Record<string, string | undefined>;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
}
export function createKernelClient(options: KernelClientOptions): Promise<KernelClient>;

export * from "./workflow.js";
export * from "./context.js";
export * from "./task-context/index.js";
export * from "./local-mcp/index.js";
export * from "./telemetry.js";
export * from "./provider.js";
export * from "./public-summary.js";
export * from "./process-recorder.js";

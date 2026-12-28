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
  modelRef?: string;
  providerRef?: string;
  model?: string;
  reasoningEffort?: string;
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
export interface ToolDescriptor {
  kind?: "native" | "callback" | "mcp" | "skill" | "filesystem";
  sideEffects?: Array<"read" | "write" | "network" | "process" | "unknown">;
  approval?: "never" | "once" | "always";
  policy?: "allow" | "ask" | "deny";
  sandbox?: "read-only" | "workspace-write" | "isolated";
  timeoutMs?: number;
  idempotency?: "none" | "request" | "business";
  version?: string;
  owner?: string;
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
  skillIndex?: {
    version: string;
    bytes: number;
    contentAvailable: boolean;
    references: string[];
    maxBytes: 65536;
  };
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
  getSkill(query: ExtensionScope & {
    backend: Backend;
    agentRef?: string;
    id: string;
    reference?: string;
    revision: number;
  }): Promise<{
    revision: number;
    id: string;
    description: string;
    route: "native-skill" | "instructions";
    index: NonNullable<ExtensionItem["skillIndex"]>;
    reference: string;
    content: string;
    bytes: number;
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
    catalogVersion: 1;
    backends: {
      backend: Backend;
      agentRef?: string;
      available: boolean;
      capabilities: string[];
      negotiatedAtStart: boolean;
    }[];
    tools: {
      name: string;
      description: string;
      inputSchema: Record<string, unknown>;
      transport: "mcp" | "callback";
      requiredCapability: "mcp" | "callback-tools";
      descriptor?: ToolDescriptor;
    }[];
    mcpServers: {
      name: string;
      transport: string;
      requiredCapability: "mcp";
    }[];
    skills: { name: string; requiredCapability: "skills" }[];
    models: {
      gateways: Record<string, {
        protocol: "openai-responses" | "openai-chat" | "anthropic-messages";
        provider?: string;
        baseUrl: string;
      }>;
      profiles: Record<string, {
        model: string;
        gateway: string;
        reasoningEfforts: string[];
        defaultReasoningEffort?: string;
      }>;
    };
  }>;
  start(spec: Execution): Promise<unknown>;
  replay(after?: string): Promise<{ through: string }>;
  injectPrompt(
    input: string,
    clientRequestId?: string,
  ): Promise<{
    state: "deferred" | "accepted" | "applied" | "rejected" | "unconfirmed";
  }>;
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
export interface KernelServerOptions extends Omit<RuntimePoolOptions, "modes" | "maxPerOwner"> {
  binary: string;
  config: string;
  /** Explicit worker environment. Defaults to an empty environment. */
  env?: Record<string, string | undefined>;
  /** Prevent cross-session process sharing even on Codex and DSH. */
  sessionOnly?: boolean;
  /** Aggregate soft limit for idle engine groups on Linux. Zero disables sampling. */
  idleRssMiB?: number;
}
export interface KernelServer {
  createClient(options: Pick<KernelClientOptions,
    "commitEvent" | "invokeTool" | "requestTimeoutMs" | "toolTimeoutMs" | "closeTimeoutMs"
  >): Promise<KernelClient>;
  /** Drain existing channels. Close each client first. Reject on unconfirmed OS exit. */
  close(): Promise<void>;
}
export function createKernelServer(options: KernelServerOptions): KernelServer;
export interface RuntimeManagerRoute {
  binary: string;
  config: string;
  env?: Record<string, string | undefined>;
}
export interface RuntimeManagerOpenOptions {
  profile: RuntimeProfile;
  /** Optional route override for this lease. */
  route?: Partial<RuntimeManagerRoute>;
  runtimeSignal?: AbortSignal;
  commitEvent: (event: RuntimeEvent, signal: AbortSignal) => unknown;
  invokeTool?: (req: ToolRequest, signal: AbortSignal) => unknown;
  toolTimeoutMs?: number;
  requestTimeoutMs?: number;
  closeTimeoutMs?: number;
}
export interface RuntimeContinuationOptions {
  /** New immutable route. ownerId and sessionId must match the previous lease. */
  profile: RuntimeProfile;
  /** Durable conversation messages replayed as user/assistant context. */
  history?: Array<{ role: "user" | "assistant"; content: string; agentId?: string }>;
  /** Structured facts replayed as portable user/assistant context. Use this or history. */
  transcript?: PortableTranscriptSegment[];
  /** A fresh Kernel execution spec. nativeSessionId and history are rejected. */
  start: Record<string, unknown>;
  route?: Partial<RuntimeManagerRoute>;
  runtimeSignal?: AbortSignal;
}

export type PortableTranscriptSegment =
  | { kind: "message"; role: "user" | "assistant"; content: string; agentId?: string }
  | { kind: "prompt-injection"; content: string }
  | { kind: "tool-call"; callId: string; name: string; input?: unknown }
  | { kind: "tool-result"; callId: string; status: string; output?: unknown }
  | { kind: "approval"; requestId: string; status: string; summary?: string }
  | {
      kind: "file-diff";
      path: string;
      status?: string;
      summary?: string;
      diff?: string;
    }
  | { kind: "artifact"; ref: string; label?: string; mediaType?: string };
export declare function portableTranscriptToHistory(
  transcript: PortableTranscriptSegment[],
): Array<{ role: "user" | "assistant"; content: string; agentId?: string }>;
export declare const portableTranscriptLimits: {
  readonly maxSegments: 4096;
  readonly maxSegmentBytes: 65536;
  readonly maxHistoryBytes: 262144;
};
export interface ManagedRuntime {
  readonly leaseId: string;
  readonly ownerId: string;
  readonly actorId?: string;
  readonly revision?: string;
  readonly sessionId: string;
  readonly profile: RuntimeProfile;
  readonly client: KernelClient;
  readonly completion: Promise<RuntimeEvent>;
  /** Close the client and release the owner/session lane. */
  close(): Promise<void>;
}
export interface RuntimeManagerOptions {
  runtimePool?: RuntimePool;
  poolOptions?: RuntimePoolOptions;
  /** Defaults used when routeForProfile and open.route omit a field. */
  binary?: string;
  config?: string;
  env?: Record<string, string | undefined>;
  /** Resolve a trusted backend route from the immutable profile. */
  routeForProfile?: (
    profile: RuntimeProfile,
    request: RuntimeManagerOpenOptions,
  ) =>
    | Partial<RuntimeManagerRoute>
    | undefined
    | Promise<Partial<RuntimeManagerRoute> | undefined>;
  maxSessions?: number;
  /** By default a manager-created pool is closed with the manager. */
  ownsPool?: boolean;
}
export interface RuntimeManagerStats {
  sessions: number;
  opening: number;
  active: number;
  closed: boolean;
  pool?: ReturnType<RuntimePool["stats"]>;
}
export interface RuntimeManager {
  open(options: RuntimeManagerOpenOptions): Promise<ManagedRuntime>;
  acquire(options: RuntimeManagerOpenOptions): Promise<ManagedRuntime>;
  release(runtime: ManagedRuntime): Promise<void>;
  /** Close the previous harness and continue the same logical conversation on a new route. */
  continue(runtime: ManagedRuntime, options: RuntimeContinuationOptions): Promise<ManagedRuntime>;
  /** Alias for continue, useful for UI model/harness switch actions. */
  switch(runtime: ManagedRuntime, options: RuntimeContinuationOptions): Promise<ManagedRuntime>;
  stats(): RuntimeManagerStats;
  close(): Promise<void>;
  readonly runtimePool: RuntimePool;
}
export function createRuntimeManager(options?: RuntimeManagerOptions): RuntimeManager;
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
  modelRef?: string;
  providerRef?: string;
  model?: string;
  /** Provider-neutral thinking budget mapped by the selected model gateway. */
  reasoningEffort?: string;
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
  modelRef?: string;
  providerRef?: string;
  model?: string;
  reasoningEffort?: string;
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

export interface AgentBundleTool {
  name: string;
  transport: "mcp" | "callback";
}
export interface AgentBundle {
  kind: "agent-kernel.agent-bundle";
  schemaVersion: "agent.bundle/v1";
  id: string;
  version: string;
  displayName: string;
  description?: string;
  profile: {
    backend: Backend;
    agentRef?: string;
    workspaceRef: string;
    policyRef: string;
    credentialRef?: string;
    model?: string;
    modelRef?: string;
    providerRef?: string;
    reasoningEffort?: string;
    modeId?: string;
    requiredCapabilities: string[];
  };
  capabilities: {
    tools: AgentBundleTool[];
    skills: string[];
    extensions: string[];
  };
  resources: Array<{
    kind: string;
    ref: string;
    access: "read_only" | "read_write";
    revision?: string;
  }>;
  permissions: { approvalMode?: "never" | "on-risk" | "always"; allow?: string[] };
  events: { detail?: "compact" | "full"; persist?: "none" | "ndjson" };
  triggers: Array<{ type: string; ref?: string; enabled?: boolean }>;
  compatibility: { kernel?: string; uiKit?: string };
}
export function validateAgentBundle(bundle: AgentBundle): AgentBundle;
export function hashAgentBundle(bundle: AgentBundle): string;
export function exportAgentBundle(bundle: AgentBundle, options?: { pretty?: boolean }): string;
export function previewAgentBundle(
  bundle: AgentBundle,
  available?: {
    availableBackends?: string[];
    availableCapabilities?: string[];
    availableTools?: string[];
    availableSkills?: string[];
  },
): {
  valid: boolean;
  bundleHash?: string;
  bundleId?: string;
  bundleVersion?: string;
  backend?: string;
  selectedTools?: string[];
  selectedSkills?: string[];
  selectedExtensions?: string[];
  resources?: AgentBundle["resources"];
  errors: string[];
};
export function resolveAgentBundle(
  bundle: AgentBundle,
  identity: { ownerId: string; sessionId: string; actorId?: string; revision?: string },
): {
  bundle: AgentBundle;
  bundleHash: string;
  profile: RuntimeProfile;
  resources: AgentBundle["resources"];
  permissions: AgentBundle["permissions"];
  events: AgentBundle["events"];
  triggers: AgentBundle["triggers"];
};

export interface CapabilityInventory {
  catalogVersion: number;
  extensionRevision?: number;
  runtimes: Array<{
    backend: Backend;
    agentRef?: string;
    available: boolean;
    capabilities: string[];
    negotiatedAtStart: boolean;
  }>;
  tools: Array<{
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    transport: "mcp" | "callback";
    requiredCapability: "mcp" | "callback-tools";
  }>;
  mcpServers: Array<{ name: string; transport: string; requiredCapability: "mcp" }>;
  skills: Array<{ name: string; requiredCapability: "skills" }>;
  extensions: ExtensionItem[];
  botDefaults?: string[];
}
export interface CapabilityCheck {
  ok: boolean;
  errors: string[];
  inventory: CapabilityInventory;
}
export function createCapabilityRegistry(client: Pick<KernelClient, "catalog" | "listExtensions">): {
  inventory(input: {
    policyRef: string;
    workspaceRef: string;
    backend?: Backend;
    agentRef?: string;
    botRef?: string;
    includePrompts?: boolean;
  }): Promise<CapabilityInventory>;
  check(input: {
    policyRef: string;
    workspaceRef: string;
    backend: Backend;
    agentRef?: string;
    botRef?: string;
    requiredCapabilities?: string[];
    tools?: string[];
    skills?: string[];
    extensions?: string[];
  }): Promise<CapabilityCheck>;
};

export type SessionResourceKind =
  | "workspace"
  | "repository"
  | "file"
  | "dataset"
  | "sandbox";
export interface SessionResource {
  kind: SessionResourceKind;
  ref: string;
  access: "read_only" | "read_write";
  revision?: string;
}
export interface SessionResourceSnapshot {
  readonly kind: "agent-kernel.session-resource-snapshot";
  readonly version: 1;
  readonly revision: number;
  readonly hash: string;
  readonly resources: readonly SessionResource[];
}
export interface SessionResourceUpdate {
  readonly revision: number;
  readonly applyOnNextSession: boolean;
  readonly snapshot: SessionResourceSnapshot;
}
export interface SessionResourceManager {
  openSession(sessionId: string, resources?: SessionResource[]): SessionResourceSnapshot;
  closeSession(sessionId: string): boolean;
  getSession(sessionId: string): SessionResourceSnapshot | null;
  update(
    resources: SessionResource[],
    options?: { expectedRevision?: number; applyOnNextSession?: boolean },
  ): SessionResourceUpdate;
  stats(): { revision: number; sessions: number; resources: number; closed: boolean };
  close(): void;
}
export function createSessionResourceManager(options?: {
  resources?: SessionResource[];
}): SessionResourceManager;

export type McpSnapshotTransport = "stdio" | "http" | "sse" | "callback";
export interface McpSnapshotServer {
  readonly id: string;
  readonly name: string;
  readonly transport: McpSnapshotTransport;
  readonly version?: string;
}
export interface McpSnapshotTool {
  readonly name: string;
  readonly description: string;
  readonly serverId: string;
  readonly inputSchema: Record<string, unknown>;
  readonly requiredCapability: "mcp" | "callback-tools";
}
export interface McpCapabilitySnapshot {
  readonly kind: "agent-kernel.mcp-capability-snapshot";
  readonly version: 1;
  readonly policyRef: string;
  readonly workspaceRef: string;
  readonly revision: number;
  readonly servers: readonly McpSnapshotServer[];
  readonly tools: readonly McpSnapshotTool[];
  readonly permissions: {
    readonly allowedCapabilities: readonly ("mcp" | "callback-tools")[];
    readonly deniedCapabilities: readonly ("mcp" | "callback-tools")[];
  };
  readonly hash: string;
}
export function createMcpCapabilitySnapshot(options: {
  policyRef: string;
  workspaceRef: string;
  revision?: number;
  servers?: McpSnapshotServer[];
  tools?: McpSnapshotTool[];
  permissions?: {
    allowedCapabilities?: ("mcp" | "callback-tools")[];
    deniedCapabilities?: ("mcp" | "callback-tools")[];
  };
}): McpCapabilitySnapshot;
export function hashMcpCapabilitySnapshot(snapshot: McpCapabilitySnapshot): string;
export function validateMcpCapabilitySnapshot(snapshot: McpCapabilitySnapshot): McpCapabilitySnapshot;

export type DriverBackend = Backend;
export type DriverSessionStrategy = "shared" | "session" | "ephemeral";
export type DriverResumeMode = "native" | "replay" | "none";
export type DriverCapability =
  | "stream"
  | "resume"
  | "cancel"
  | "approval"
  | "mcp"
  | "callback-tools"
  | "skills"
  | "steer";
export interface DriverSpec {
  backend: DriverBackend;
  version: number;
  sessionStrategy: DriverSessionStrategy;
  resume: DriverResumeMode;
  capabilities: readonly DriverCapability[];
}
export interface DriverRegistry {
  get(backend: DriverBackend): DriverSpec | null;
  supports(backend: DriverBackend, capability: DriverCapability): boolean;
  list(): readonly DriverSpec[];
  snapshot(): { kind: "agent-kernel.driver-registry"; version: 1; drivers: readonly DriverSpec[] };
}
export const builtinDrivers: readonly DriverSpec[];
export function createDriverRegistry(options?: { drivers?: readonly DriverSpec[] }): DriverRegistry;
export interface CanonicalEventLogSnapshot {
  kind: "agent-kernel.canonical-event-log";
  version: 1;
  backend?: DriverBackend;
  driverVersion?: number;
  sessionId: string;
  runId: string;
  executionId: string;
  epoch: string;
  through: string;
  state: "idle" | "running" | "ended" | "closed";
  closed: boolean;
  cancelRequested: "turn" | "session" | null;
  pendingApprovals: readonly string[];
  eventCount: number;
}
export function createCanonicalEventLog(
  source: Pick<Execution, "sessionId" | "runId" | "executionId" | "epoch">,
  options?: { driver?: DriverSpec },
): {
  record(event: RuntimeEvent): { accepted: boolean; duplicate: boolean; through: string };
  requestCancel(scope?: "turn" | "session"): { scope: "turn" | "session"; through: string };
  snapshot(): CanonicalEventLogSnapshot;
};

export class RuntimeRouteError extends Error {
  readonly code: string;
}
export interface RuntimeRouteLease {
  readonly ownerId: string;
  readonly actorId?: string;
  readonly revision?: string;
  readonly sessionId: string;
  readonly executionId: string;
  readonly runId: string;
  readonly epoch: string;
}
export interface RuntimeRouteContext {
  readonly kind: "agent-kernel.runtime-route-context";
  readonly version: 1;
  readonly laneId: string;
  readonly operation?: "model" | "tool";
  readonly operationId?: string;
  readonly lease: RuntimeRouteLease;
  readonly profile: RuntimeProfile;
  readonly signal: AbortSignal;
  assertActive(): void;
}
export interface RuntimeRoute {
  request?: (input: unknown, context: RuntimeRouteContext) => unknown;
  modelRequest?: (input: unknown, context: RuntimeRouteContext) => unknown;
  invokeTool?: (input: unknown, context: RuntimeRouteContext) => unknown;
  toolCallback?: (input: unknown, context: RuntimeRouteContext) => unknown;
  close?: (reason: Error | unknown, context: RuntimeRouteContext) => unknown;
  cancel?: (reason: Error | unknown, context: RuntimeRouteContext) => unknown;
}
export interface RuntimeRouteSetup {
  readonly laneId: string;
  readonly lease: RuntimeRouteLease;
  readonly profile: RuntimeProfile;
  readonly signal: AbortSignal;
  readonly context: RuntimeRouteContext;
}
export interface RuntimeRouteLane {
  readonly id: string;
  readonly lease: RuntimeRouteLease;
  readonly profile: RuntimeProfile;
  readonly state: "open" | "cancelled" | "closed" | "stale";
  readonly signal: AbortSignal;
  request(input: unknown): Promise<unknown>;
  invokeTool(input: unknown): Promise<unknown>;
  modelRequest(input: unknown): Promise<unknown>;
  toolCallback(input: unknown): Promise<unknown>;
  dispatch(operation: "model" | "tool", input: unknown): Promise<unknown>;
  assertActive(): void;
  cancel(reason?: string | Error): Promise<void>;
  close(reason?: string | Error): Promise<void>;
}
export interface RuntimeRouteMultiplexerOptions {
  profile: RuntimeProfile;
  createRoute: (context: RuntimeRouteSetup) => RuntimeRoute | Promise<RuntimeRoute>;
  maxLanes?: number;
  maxPerSession?: number;
  signal?: AbortSignal;
}
export interface RuntimeRouteMultiplexer {
  open(input?: {
    profile?: RuntimeProfile;
    sessionId?: string;
    executionId?: string;
    runId?: string;
    epoch?: string;
  }): Promise<RuntimeRouteLane>;
  openLane: RuntimeRouteMultiplexer["open"];
  rotate(profile: RuntimeProfile): Promise<void>;
  updateProfile: RuntimeRouteMultiplexer["rotate"];
  dispatch(
    lane: RuntimeRouteLane | string,
    operation: "model" | "tool",
    input: unknown,
  ): Promise<unknown>;
  cancel(lane: RuntimeRouteLane | string, reason?: string | Error): Promise<void>;
  readonly profile: RuntimeProfile;
  readonly closed: boolean;
  readonly size: number;
  getLane(id: string): RuntimeRouteLane | null;
  stats(): {
    active: number;
    closed: boolean;
    routeRevision?: string;
    lanes: Array<{
      id: string;
      sessionId: string;
      executionId: string;
      state: RuntimeRouteLane["state"];
      operations: number;
    }>;
  };
  close(): Promise<void>;
}
export function createRouteMultiplexer(
  options: RuntimeRouteMultiplexerOptions,
): RuntimeRouteMultiplexer;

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
export * from "./evidence-gates.js";
export * from "./context.js";
export * from "./task-context/index.js";
export * from "./local-mcp/index.js";
export * from "./telemetry.js";
export * from "./provider.js";
export * from "./public-summary.js";
export * from "./process-recorder.js";

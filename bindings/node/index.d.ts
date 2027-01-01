import type {
  Backend, Execution, DriverCapability, DriverSessionStrategy, DriverResumeMode, RunPreview, RunAccepted,
} from "./protocol.generated.js";
import type { RunRegistry, RunRegistryOptions, BotRuntime } from "./run-registry.d.ts";
export type {
  Backend, Execution, DriverCapability, DriverSessionStrategy, DriverResumeMode, RunPreview, RunAccepted,
  ContextPlan, ContextReport, RuntimeEventType, HostToolReply,
} from "./protocol.generated.js";
export declare function createRunRegistry(options?: RunRegistryOptions): Promise<RunRegistry>;
export declare function createBotRuntime(options?: RunRegistryOptions): Promise<BotRuntime>;
export declare const RunRegistryError: typeof import("./run-registry.d.ts").RunRegistryError;
export type { RunRegistry, RunRegistryOptions, BotRuntime };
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
  preview(spec: Execution): Promise<RunPreview>;
  /** A v1 host adapter may consume the admission receipt internally. */
  start(spec: Execution): Promise<RunAccepted | void>;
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
export type RuntimeMode = DriverSessionStrategy;
export interface RuntimePoolOptions {
  modes?: {
    codex?: RuntimeMode;
    dsh?: RuntimeMode;
    claude?: Exclude<RuntimeMode, "shared">;
  };
  maxWorkers?: number;
  /** Cap warm idle workers. Defaults to maxWorkers. Set to zero to disable retention. */
  maxIdleWorkers?: number;
  maxActive?: number;
  maxPerOwner?: number;
  maxPerRuntime?: number;
  maxPending?: number;
  waitMs?: number;
  idleMs?: number;
  maxUses?: number;
  /** Explicit Rust Host Supervisor binary. */
  hostBinary?: string;
  /** Distribution directory containing the Rust Host binary. */
  distribution?: string;
  /** Supervisor SQLite state path. Defaults to an in-memory store. */
  db?: string;
  /** Environment passed to the Rust Host Supervisor process. */
  env?: Record<string, string | undefined>;
  /** Maximum logical sessions held by the Rust Host. */
  maxSessions?: number;
}
export interface RuntimeStats {
  active: number;
  pending: number;
  workers: number;
  idle: number;
  retiring: number;
  draining: boolean;
  /** Lifetime queue exits, including cancelled and closed waiters. */
  queue: {
    waited: number;
    totalWaitMs: number;
    maxWaitMs: number;
    timeouts: number;
    /** Immediate capacity rejections, excluded from waited and duration. */
    overflows: number;
  };
}
export interface RuntimePool {
  stats(): RuntimeStats & {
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
export interface RuntimeSupervisorOptions {
  distribution: string;
  hostBinary?: string;
  db?: string;
  env?: Record<string, string | undefined>;
  maxSessions?: number;
  maxActive?: number;
  /** Lazily retire Rust workers after this many idle milliseconds. */
  idleMs?: number;
  /** Internal launch mode used by the fixed-route Rust server facade. */
  workerMode?: "pool" | "server";
  /** Pin the trusted config digest for the lifetime of a fixed server. */
  snapshotConfig?: boolean;
  /** Rust server limits forwarded when workerMode is `server`. */
  workerLimits?: Record<string, unknown>;
}
export interface RuntimeSupervisorPool {
  open(request: Record<string, unknown>): Promise<unknown>;
  stats(): Promise<Record<string, unknown>>;
  /** Last Rust snapshot available without an asynchronous RPC. */
  statsSnapshot?(): Record<string, unknown>;
  close(): Promise<void>;
}
export function createRuntimeSupervisorPool(
  options: RuntimeSupervisorOptions,
): RuntimeSupervisorPool;
export interface KernelServerOptions extends Omit<RuntimePoolOptions, "modes" | "maxPerOwner"> {
  binary: string;
  config: string;
  /** Explicit worker environment. Defaults to an empty environment. */
  env?: Record<string, string | undefined>;
  /** Prevent cross-session process sharing even on Codex and DSH. */
  sessionOnly?: boolean;
  /** Aggregate soft limit for idle engine groups on Linux. Zero disables sampling. */
  idleRssMiB?: number;
  /** Explicit path to the matching Rust Host Supervisor binary. */
  hostBinary?: string;
}
export interface KernelServer {
  /** Latest Rust scheduler snapshot. Reading an unused server never starts a process. */
  stats(): Promise<RuntimeStats>;
  createClient(options: Pick<KernelClientOptions,
    "commitEvent" | "invokeTool" | "requestTimeoutMs" | "toolTimeoutMs" | "closeTimeoutMs"
  >): Promise<KernelClient>;
  /** Reject queued executions, drain active channels and await client close and confirmed OS exit. */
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
  /** New immutable route. ownerId, actorId and sessionId must match the previous lease. */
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
  /** Explicit Rust Supervisor pool. When omitted, the manager creates the Rust pool facade. */
  runtimeSupervisorPool?: RuntimeSupervisorPool;
  /** Options forwarded to the automatically-created Rust Host Supervisor. */
  runtimeSupervisorOptions?: Partial<RuntimeSupervisorOptions>;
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
type RouteFields = Pick<Execution,
  "backend" | "sessionId" | "agentRef" | "workspaceRef" | "policyRef" |
  "credentialRef" | "modelRef" | "providerRef" | "model" | "modeId" |
  "botRef" | "extensionRevision" | "tools"
>;
interface RuntimeProfileFields extends RouteFields {
  /** Provider-neutral thinking budget mapped by the selected model gateway. */
  reasoningEffort?: string;
  /** Harness transport metadata validated by the Rust assembly policy. */
  transport?: HarnessTransport;
  harnessRef?: string;
  sessionStrategy?: "shared" | "session" | "ephemeral";
  resumeMode?: "native" | "none" | "replay";
  skills: string[];
  extensions: string[];
  requiredCapabilities: string[];
}
export interface RuntimeProfileInput extends RouteFields, Partial<Pick<RuntimeProfileFields,
  "skills" | "extensions" | "requiredCapabilities" | "reasoningEffort" |
  "transport" | "harnessRef" | "sessionStrategy" | "resumeMode"
>> {
  ownerId: string;
  actorId?: string;
  revision?: string;
}
export interface RuntimeProfileSpec extends RuntimeProfileFields {}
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
    availableExtensions?: string[];
    availableResources?: ReadonlyArray<AgentBundle["resources"][number]>;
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
export type HarnessTransport = "codex-native" | "sdk-node" | "acp" | "bridge-v1" | "remote-http" | string;
export interface HarnessDescriptor {
  harnessId: string;
  transport: HarnessTransport;
  version: number;
  sessionStrategy: string;
  resumeMode: string;
  capabilities: readonly string[];
  modelProtocols: readonly string[];
  healthProbe: string;
  testedVersions: readonly string[];
  sandboxRequirements: readonly string[];
  backend?: DriverBackend;
  resume?: DriverResumeMode;
}
export interface HarnessRegistry {
  get(harnessId: string): HarnessDescriptor | null;
  supports(harnessId: string, capability: string): boolean;
  list(): readonly HarnessDescriptor[];
  snapshot(): { kind: "agent-kernel.harness-registry"; version: 1; harnesses: readonly HarnessDescriptor[] };
}
export const builtinHarnesses: readonly HarnessDescriptor[];
export function createHarnessRegistry(options?: {
  harnesses?: readonly HarnessDescriptor[];
  catalog?: { harnesses?: readonly HarnessDescriptor[]; backends?: readonly { harness?: HarnessDescriptor }[] };
}): HarnessRegistry;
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
  /** Internal physical partition identity when the turn session is supplied later. */
  runtimeSessionId?: string;
  runtimeSignal?: AbortSignal;
  /** Internal two-phase Harness switch admission. */
  runtimeReplacement?: boolean;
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
export * from "./dist/context-manifest.mjs";
export * from "./dist/context-controller.mjs";
export * from "./task-context/index.js";
export * from "./local-mcp/index.js";
export * from "./telemetry.js";
export * from "./provider.js";
export * from "./public-summary.js";
export * from "./process-recorder.js";
export { AgentApp, HostError } from "./managed/index.js";

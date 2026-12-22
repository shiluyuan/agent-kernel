import type {
  Execution,
  KernelClient,
  KernelClientOptions,
  KernelTelemetry,
  KernelTelemetryOptions,
  KernelTelemetrySnapshot,
  ToolRequest,
} from "@shiluyuan/agent-kernel-client";
import type {
  InvokeTool,
  HostConfiguration,
  RunLease,
  RunStatus,
  SessionScope,
  WorkspaceHostStore,
  KnownToolStatus,
} from "./index.js";
import type { CapabilityReport, CapabilityRef } from "./capabilities.js";
import type { ResultScope, ResultVersion } from "./results.js";

type SupervisorValue<T> = T | Promise<T>;
type Session = Pick<SessionScope, "sessionId">;
type Target = Session & { runId: string };
export interface WorkspaceMetrics {
  runId: string;
  status: RunStatus;
  snapshot:
    | (KernelTelemetrySnapshot & {
        failureCode:
          | "failed"
          | "interrupted"
          | "cancelled"
          | "cleanup_unconfirmed"
          | `answer.incomplete.${"length" | "budget" | "context" | "turns"}`
          | null;
      })
    | null;
  /** False when no committed terminal metrics exist. Check status separately. */
  final: boolean;
}
export interface DeliveryCriterion {
  id: string;
  state: "passed" | "waiting" | "failed";
}
export interface DeliveryRequirements {
  revision: string;
  files?: readonly (ResultVersion & { id: string; mediaType?: string; minBytes?: number })[];
  criteria?: readonly DeliveryCriterion[];
}
export interface DeliveryReport {
  runId: string;
  passed: boolean;
  revision: string;
  checks: DeliveryCriterion[];
}
export interface SkillProposal {
  name: string;
  useWhen: string;
  parameters?: readonly string[];
  steps: readonly string[];
  requiredTools?: readonly string[];
  outputs: readonly string[];
  acceptance: readonly string[];
}
export interface ReviewedSkill {
  draftId: string;
  authorId: string;
  reviewerId: string | null;
  state: "pending" | "approved" | "rejected";
  revision: string;
  content: {
    proposal: Required<SkillProposal>;
    source: { runId: string; questionId: string; messageId: string; version: string };
    proof: string;
  };
}
export type ExtensionRef = { kind: "skill" | "tool" | "mcp"; id: string };
export interface SupervisorInputs {
  readRunMetrics: Target;
  reconcileRun: Target;
  checkDelivery: Target;
  listCapabilities: Session;
  setCapability: Session &
    ExtensionRef & { revision: string; enabled: boolean; stopActive?: boolean };
  draftSkill: Target & { clientRequestId: string; proposal: SkillProposal };
  readSkillDraft: Session & { draftId: string };
  reviewSkill: Session & { draftId: string; revision: string; approve: boolean };
}
export interface SupervisorOutputs {
  readRunMetrics: WorkspaceMetrics;
  reconcileRun: { runId: string; resolved: number; remaining: number };
  checkDelivery: DeliveryReport;
  listCapabilities: CapabilityReport;
  setCapability: ExtensionRef & { enabled: boolean; extensionRevision: number };
  draftSkill: ReviewedSkill;
  readSkillDraft: ReviewedSkill;
  reviewSkill: ReviewedSkill;
}
export type SupervisorAction =
  keyof SupervisorInputs | "inspectCapability" | "useCapability" | "stopActive";
export interface SupervisorStore {
  /** Trusted access only. Browser operations must pass through the supervisor. */
  metrics(scope: SessionScope, runId: string): Promise<WorkspaceMetrics>;
  draft(scope: SessionScope, draftId: string): Promise<ReviewedSkill>;
}
type Query = Parameters<KernelClient["listExtensions"]>[0];
export interface WorkspaceSupervisorOptions {
  store: WorkspaceHostStore;
  authorize(
    scope: ResultScope,
    action: SupervisorAction,
    input: Readonly<Record<string, unknown>>,
  ): SupervisorValue<boolean>;
  /** Use the factory exported by the installed Node client. */
  createKernelTelemetry?(options: KernelTelemetryOptions): KernelTelemetry;
  telemetryOptions?(lease: RunLease, model?: string): KernelTelemetryOptions;
  warn?(code: string): unknown;
  retry?: { timeoutMs?: number; maxAttempts?: number; backoffMs?: number };
  /** Read-only adapter. Match the protected key to the verified downstream receipt. */
  lookupReceipt?(
    scope: ResultScope,
    ticket: { lease: RunLease; operationId: string; requestHash: string; receiptKey: string },
    signal: AbortSignal,
  ): SupervisorValue<{
    receiptKey: string;
    status: KnownToolStatus;
    output?: unknown;
  } | null>;
  /** Return a stable session-local business key for writes or null for a read. */
  effectKey?(call: ToolRequest, lease: RunLease): SupervisorValue<string | null>;
  allowTool?(call: ToolRequest, lease: RunLease): SupervisorValue<boolean>;
  extensions?(scope: ResultScope): SupervisorValue<{
    client: Pick<KernelClient, "listExtensions" | "applyExtension">;
    query: Query;
    botId: string;
    mode?: "chat" | "task";
    policyVersion: string;
  } | null>;
  requirements?(
    scope: ResultScope,
    runId: string,
  ): SupervisorValue<DeliveryRequirements | null>;
}
export interface WorkspaceSupervisor {
  usesStore(candidate: unknown): boolean;
  call<K extends keyof SupervisorInputs>(
    scope: ResultScope,
    method: K,
    input: SupervisorInputs[K],
  ): Promise<SupervisorOutputs[K]>;
  protectTool(invoke: InvokeTool): InvokeTool;
  bindCapabilities(
    scope: ResultScope,
    request: { revision: string; selected: readonly CapabilityRef[] },
  ): Promise<
    Omit<Query, "includePrompts"> & Pick<Execution, "extensions" | "extensionRevision">
  >;
  requireDelivery(scope: ResultScope, runId: string): Promise<void>;
  clientOptions(
    lease: RunLease,
    settings: HostConfiguration,
    client: KernelClientOptions,
  ): KernelClientOptions;
}
export const supervisorMethods: ReadonlySet<keyof SupervisorInputs>;
export function createWorkspaceSupervisor(
  options: WorkspaceSupervisorOptions,
): WorkspaceSupervisor;

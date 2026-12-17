import type { Execution, KernelClient } from "./index.js";

export interface WorkflowStep {
  readonly id: string;
  readonly dependsOn?: readonly string[];
}
export interface WorkflowCondition {
  /** A direct dependency. All other dependencies must succeed. */
  readonly stepId: string;
  readonly outcome: "succeeded" | "failed";
}
export interface WorkflowControlledStep extends WorkflowStep {
  readonly when?: WorkflowCondition;
  /** Pause before each admission until the host supplies an authorized decision. */
  readonly approval?: "manual";
  /** Fixed number of sequential iterations, including the first. */
  readonly repeat?: number;
  /** Reserved integer units per admission. Required with maxCost. */
  readonly cost?: number;
}
export interface WorkflowApprovalDecision {
  readonly operationId: string;
  readonly revision: number;
  readonly decision: "approve" | "deny";
}
export type WorkflowReceipt =
  | { status: "succeeded"; resultRef?: string }
  | { status: "failed" | "cancelled" | "unconfirmed"; resultRef?: never };
export interface WorkflowContext {
  readonly id: string;
  readonly operationId: string;
  /** In v2, the original step ID and its one-based iteration. */
  readonly sourceId?: string;
  readonly iteration?: number;
  readonly signal: AbortSignal;
  readonly dependencies: readonly {
    readonly id: string;
    readonly operationId: string;
    readonly resultRef?: string;
    readonly status?: "succeeded" | "failed";
  }[];
}
export interface WorkflowSnapshot {
  readonly schemaVersion: 1;
  readonly planVersion?: 2;
  readonly planHash?: string;
  readonly id: string;
  readonly version: string;
  readonly revision: number;
  readonly cancelled: boolean;
  readonly stopReason?: "step-limit" | "cost-limit" | "deadline";
  readonly status: WorkflowReceipt["status"] | "running" | "cancelling";
  readonly steps: readonly {
    readonly id: string;
    readonly dependsOn: readonly string[];
    readonly operationId: string;
    readonly status: WorkflowReceipt["status"] | "pending" | "running" | "blocked" | "skipped";
    readonly resultRef?: string;
    readonly sourceId?: string;
    readonly iteration?: number;
    readonly when?: WorkflowCondition;
    readonly cost?: number;
    readonly approval?: "pending" | "approved" | "denied";
    readonly decisionRevision?: number;
  }[];
}
interface WorkflowHost {
  id: string;
  version: string;
  concurrency?: number;
  cancelTimeoutMs?: number;
  run(context: WorkflowContext): WorkflowReceipt | Promise<WorkflowReceipt>;
  /** Commit atomically before resolving. Throw or return false on conflict. */
  save(next: WorkflowSnapshot, expectedRevision: number): void | boolean | Promise<void | boolean>;
  resume?: WorkflowSnapshot;
  /** Read an existing receipt only. Never dispatch a new operation here. */
  reconcile?(context: WorkflowContext): WorkflowReceipt | Promise<WorkflowReceipt>;
}
export type WorkflowOptions = WorkflowHost & (
  | { planVersion?: 1; steps: readonly WorkflowStep[] }
  | {
      planVersion: 2;
      /** Append dependent steps to a trusted successful v2 snapshot. Requires maxSteps.
       * Mutually exclusive with resume, reconcile and approvalDecision. */
      extendFrom?: WorkflowSnapshot;
      steps: readonly WorkflowControlledStep[];
      /** Accept only after checking the caller, current permissions and latest stored revision. */
      approvalDecision?: WorkflowApprovalDecision;
      /** Maximum number of admitted operations, including unconfirmed ones. */
      maxSteps?: number;
      /** Maximum sum of declared cost units across admissions. */
      maxCost?: number;
      /** Absolute Unix time in milliseconds. */
      deadlineMs?: number;
    }
);
export interface WorkflowHandle {
  /** Also resolves when only manual approvals can unlock further progress. */
  readonly completion: Promise<WorkflowSnapshot>;
  cancel(): void;
  snapshot(): WorkflowSnapshot;
}
export function createWorkflow(options: WorkflowOptions): WorkflowHandle;
export function runWorkflowWorker(
  signal: AbortSignal,
  client: KernelClient,
  execution: Execution,
): Promise<WorkflowReceipt>;

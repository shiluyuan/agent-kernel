import type { Execution, KernelClient } from "./index.js";

export interface WorkflowStep {
  readonly id: string;
  readonly dependsOn?: readonly string[];
}
export type WorkflowReceipt =
  | { status: "succeeded"; resultRef?: string }
  | { status: "failed" | "cancelled" | "unconfirmed"; resultRef?: never };
export interface WorkflowContext {
  readonly id: string;
  readonly operationId: string;
  readonly signal: AbortSignal;
  readonly dependencies: readonly {
    readonly id: string;
    readonly operationId: string;
    readonly resultRef?: string;
  }[];
}
export interface WorkflowSnapshot {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly version: string;
  readonly revision: number;
  readonly cancelled: boolean;
  readonly status: WorkflowReceipt["status"] | "running" | "cancelling";
  readonly steps: readonly {
    readonly id: string;
    readonly dependsOn: readonly string[];
    readonly operationId: string;
    readonly status: WorkflowReceipt["status"] | "pending" | "running" | "blocked";
    readonly resultRef?: string;
  }[];
}
export interface WorkflowOptions {
  id: string;
  version: string;
  steps: readonly WorkflowStep[];
  concurrency?: number;
  cancelTimeoutMs?: number;
  run(context: WorkflowContext): WorkflowReceipt | Promise<WorkflowReceipt>;
  /** Commit atomically before resolving. Throw or return false on conflict. */
  save(next: WorkflowSnapshot, expectedRevision: number): void | boolean | Promise<void | boolean>;
  resume?: WorkflowSnapshot;
  /** Read an existing receipt only. Never dispatch a new operation here. */
  reconcile?(context: WorkflowContext): WorkflowReceipt | Promise<WorkflowReceipt>;
}
export interface WorkflowHandle {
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

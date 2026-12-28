import type { Execution, RuntimeEvent, RuntimeEventType } from "./index.js";
export declare const runtimeEventTypes: readonly RuntimeEventType[];
export declare function runtimeEventFilter(
  selected: readonly string[],
): (event: Pick<RuntimeEvent, "type">) => boolean;
export interface ProcessSpan {
  kind: "tool" | "reasoning";
  id: string;
  startedAtMs: number | null;
  endedAtMs: number | null;
  durationMs: number | null;
  status:
    | "running"
    | "complete"
    | "interrupted"
    | "succeeded"
    | "failed"
    | "denied"
    | "cancelled"
    | "unknown";
}
export interface ProcessSnapshot {
  sessionId: string;
  runId: string;
  through: string;
  closed: boolean;
  truncated: boolean;
  durationMs: number | null;
  spans: ProcessSpan[];
}
export declare function createProcessRecorder(
  source: Pick<Execution, "executionId" | "epoch" | "sessionId" | "runId">,
  options?: { limit?: number },
): {
  observe(event: RuntimeEvent, atMs?: number | null): boolean;
  snapshot(): ProcessSnapshot;
};

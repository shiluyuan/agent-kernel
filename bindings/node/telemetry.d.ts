import type { Backend, RuntimeEvent, ToolRequest } from "./index.js";

export type TokenField = "input" | "output" | "cacheRead" | "cacheWrite" | "reasoning";
export interface KernelTelemetryOptions {
  model?: string;
  sessionBaseline?: Partial<Record<TokenField, string | null>>;
  price?: {
    version: string;
    model: string;
    currency: string;
    perMillion: Record<"input" | "output", string> & Partial<Record<TokenField, string>>;
  };
}
export interface KernelCallMetrics {
  started: number;
  active: number;
  completed: number;
  succeeded: number;
  failed: number;
  denied: number;
  cancelled: number;
  unknown: number;
  timed: number;
  totalMs: number | null;
  maxMs: number | null;
}
type UsageIssue = "invalid_usage" | "mixed_usage" | "observation_limit" | "counter_reset";
export interface KernelTelemetrySnapshot {
  traceId: string;
  backend: Backend | null;
  outcome: "succeeded" | "failed" | "cancelled" | "interrupted" | null;
  cleanup: "confirmed" | "unconfirmed" | null;
  through: string;
  events: number;
  incomplete: boolean;
  commitFailures: number;
  firstDeltaMs: number | null;
  durationMs: number | null;
  cleanupMs: number | null;
  tools: KernelCallMetrics;
  callbacks: KernelCallMetrics;
  models: KernelCallMetrics;
  diagnostics: Record<"info" | "warning" | "error" | "other", number>;
  usage: {
    scope: "request" | "run" | "session" | null;
    mode: "delta" | "snapshot" | "cumulative" | null;
    observations: number;
    counts: Record<TokenField, string | null>;
    issue: UsageIssue | null;
  };
  cost: string | null;
  currency: string | null;
  priceVersion: string | null;
  costIssue: UsageIssue | "incomplete" | "missing_usage" | "missing_price"
    | "unmatched_model" | "missing_baseline" | "missing_count" | null;
}
interface Hooks {
  commitEvent: (event: RuntimeEvent, signal: AbortSignal) => unknown;
  invokeTool?: (request: ToolRequest, signal: AbortSignal) => unknown;
}
export interface KernelTelemetry {
  wrap(hooks: Hooks): Hooks;
  observe(event: RuntimeEvent, atMs?: number | null): boolean;
  measureModel<T>(fn: () => T): Promise<Awaited<T>>;
  snapshot(): KernelTelemetrySnapshot;
}
export function createKernelTelemetry(options?: KernelTelemetryOptions): KernelTelemetry;

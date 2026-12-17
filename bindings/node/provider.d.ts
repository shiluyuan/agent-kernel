export type ProviderFailure =
  | "AUTH"
  | "QUOTA"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "UNKNOWN_MODEL"
  | "TIMEOUT"
  | "TRANSPORT"
  | "SERVER"
  | "RATE_LIMIT"
  | "UNCLASSIFIED_LIMIT"
  | "INVALID_REQUEST";
export function classifyProviderFailure(
  status: number,
  body?: unknown,
): ProviderFailure;
export interface ProviderSnapshot {
  state: "closed" | "open" | "half-open";
  retryAt: string | null;
  lastFailure: ProviderFailure | null;
  consecutiveFailures: number;
  inFlight: number;
  completed: number;
  failed: number;
  blocked: number;
  meanMs: number | null;
}
export interface ProviderCircuit {
  admit():
    | { allowed: false; failure: ProviderFailure }
    | {
        allowed: true;
        finish(
          outcome: ProviderFailure | "completed" | "cancelled",
          retryAfter?: string | null,
        ): void;
      };
  snapshot(): ProviderSnapshot;
}
export function createProviderCircuit(options?: {
  now?: () => number;
}): ProviderCircuit;

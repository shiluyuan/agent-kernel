import type { openAgentTurns, AgentTurnScope } from "./agent-turns.js";
type Failure = {
  kind: "limited" | "unavailable" | "uncertain" | "blocked";
  status: number | null;
  retryAt: number | null;
};
export type ModelStepState = Omit<Failure, "kind"> & {
  kind: Failure["kind"] | "ready" | "running" | "succeeded";
  revision: number;
  attempt: number;
  retryable: boolean;
};
export function classifyModelFailure(
  error: unknown,
  attempt?: number,
  now?: number,
): Failure;
export function modelStep(
  store: ReturnType<typeof openAgentTurns>,
  scope: AgentTurnScope,
  name: string,
  options?: { now?: () => number; leaseMs?: number; maxAttempts?: number },
): {
  status(): ModelStepState;
  run<T>(options: {
    revision: number;
    confirmUncertain?: boolean;
    invoke(): Promise<T>;
    commit(result: T): void;
  }): Promise<ModelStepState>;
  reconcile<T>(options: {
    revision: number;
    lookup(ticket: { name: string; attempt: number }): Promise<T | null>;
    commit(result: T): void;
  }): Promise<ModelStepState>;
};

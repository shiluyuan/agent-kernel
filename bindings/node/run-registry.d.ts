export interface RunRegistryOptions {
  binary?: string;
  db?: string;
  maxSessions?: number;
  maxActive?: number;
  idleMs?: number;
  sha256?: string;
}
export class RunRegistryError extends Error {
  readonly code: string;
}
export interface RunRegistry {
  request(method: string, params?: Record<string, unknown>): Promise<any>;
  close(): Promise<void>;
  createRun(input: Record<string, unknown>): Promise<any>;
  spawnRun(input: Record<string, unknown>): Promise<any>;
  joinRuns(input: Record<string, unknown>): Promise<any>;
  getRun(runId: string): Promise<any>;
  listRuns(filter?: Record<string, unknown>): Promise<any>;
  admitRun(input: Record<string, unknown>): Promise<any>;
  startRun(input: Record<string, unknown>): Promise<any>;
  heartbeatRun(input: Record<string, unknown>): Promise<any>;
  finishRun(input: Record<string, unknown>): Promise<any>;
  recoverRun(input: Record<string, unknown>): Promise<any>;
  pauseRun(input: Record<string, unknown>): Promise<any>;
  resumeRun(input: Record<string, unknown>): Promise<any>;
  cancelRun(input: Record<string, unknown>): Promise<any>;
  closeRun(input: Record<string, unknown>): Promise<any>;
  bindLane(input: Record<string, unknown>): Promise<any>;
  appendLaneEvent(input: Record<string, unknown>): Promise<any>;
  nextLaneEvent(input: Record<string, unknown>): Promise<any>;
  ackLaneEvent(input: Record<string, unknown>): Promise<any>;
  closeLane(input: Record<string, unknown>): Promise<any>;
  createContextSnapshot(input: Record<string, unknown>): Promise<any>;
  forkContextSnapshot(input: Record<string, unknown>): Promise<any>;
  mergeContextSnapshot(input: Record<string, unknown>): Promise<any>;
  reconcileContextSnapshot(input: Record<string, unknown>): Promise<any>;
  acquireWorkspaceLease(input: Record<string, unknown>): Promise<any>;
  releaseWorkspaceLease(input: Record<string, unknown>): Promise<any>;
}
export function createRunRegistry(options?: RunRegistryOptions): Promise<RunRegistry>;
export interface BotRun {
  readonly run: Record<string, unknown>;
  events(after?: number, options?: { follow?: boolean; intervalMs?: number; signal?: AbortSignal }): AsyncIterable<Record<string, unknown>>;
  spawn(input: Record<string, unknown>): Promise<any>;
  join(strategy?: "all" | "anySuccess" | "collectSuccess" | "failFast"): Promise<any>;
  ack(sequence: number): Promise<any>;
  appendEvent(payload: unknown): Promise<any>;
  heartbeat(): Promise<any>;
  finish(status?: "succeeded" | "completed" | "failed" | "cancelled" | "canceled" | "interrupted", reason?: string): Promise<any>;
  cancel(): Promise<any>;
  pause(): Promise<any>;
  resume(): Promise<any>;
  recover(reason?: string): Promise<any>;
  close(): Promise<any>;
}
export interface BotRuntime {
  readonly registry: RunRegistry;
  start(input: Record<string, unknown>): Promise<BotRun>;
  close(): Promise<void>;
}
export function createBotRuntime(options?: RunRegistryOptions): Promise<BotRuntime>;

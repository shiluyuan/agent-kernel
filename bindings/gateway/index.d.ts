import type { levels } from "@shiluyuan/agent-kernel-gateway/levels";
export type Protocol = "responses" | "chat-completions" | "messages";
export type Auth = "bearer" | "x-api-key";
export type ThinkingMode = "adaptive" | "budget";
export type Effort = (typeof levels)[number];
export type ProviderFailure =
  | "INVALID_REQUEST"
  | "AUTH"
  | "QUOTA"
  | "UNKNOWN_MODEL"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "RATE_LIMIT"
  | "UNCLASSIFIED_LIMIT"
  | "TIMEOUT"
  | "SERVER"
  | "TRANSPORT";
export interface Route {
  protocol: Protocol;
  model: string;
  maxTokens: number;
  effort?: Effort;
  thinkingMode?: ThinkingMode;
  officialOpenai?: boolean;
  strictTools?: boolean;
  allowDone?: boolean;
}
export interface Tokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}
export interface Receipt {
  reportedModel?: string;
  usage?: Tokens;
}
export type WireEvent = { type: string; [name: string]: any } | null;
export interface Batch {
  events: WireEvent[];
  accepted: boolean;
  terminal: boolean;
  completed: boolean;
  truncated: boolean;
  receipt: Receipt;
  failure: ProviderFailure | null;
  outputBytes: Array<["tool" | "text", number]>;
  tool: { type: "tool_use"; id: string; name: string; input: Record<string, unknown> } | null;
}
export interface Stream {
  feed(bytes: Uint8Array | string): Batch;
  finish(): Batch;
  cancel(): void;
}
export interface Exchange extends Stream {
  payload: Record<string, unknown>;
}
export interface Gateway {
  prepare(
    body: object,
    tools?: readonly object[],
    instructions?: string,
    buffered?: boolean,
  ): Exchange;
}
export function createGateway(route: Route): Gateway;
export function decodeMessages(names?: Iterable<string>): Stream;
export function frame(event: WireEvent): string;
export function transport(
  protocol: Protocol,
  origin: string,
  auth?: Auth,
): {
  path: "responses" | "chat/completions" | "messages";
  auth: Auth;
  headers: Record<string, string>;
  officialOpenai: boolean;
};
export function snapshotIntervalMs(units: number): number;
export function allowedResponseEvent(event: object, tools: readonly object[]): boolean;
export function messageThinking(
  mode: ThinkingMode | undefined,
  effort: string | undefined,
  limit: number,
): Record<string, unknown>;
export function responseTokens(response?: object): Tokens | undefined;
export function providerFailure(status: number, body?: unknown): ProviderFailure;
export function workerMessages(
  messages: unknown,
): Array<{ role: "user" | "assistant"; content: string | Record<string, unknown>[] }>;
export function discoverModels(data: unknown[]): {
  models: string[];
  policies?: Array<{ model: string; efforts: Effort[] }>;
};
export function capabilities(): Record<"levels" | "adaptive" | "budget", Effort[]>;

// Generated from src/index.mts. Do not edit this compiled copy.
// Only data crosses the ABI. The module has no imports or network access.
// Share compiled code, never a turn's mutable memory or tool history.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { gateway, reader, run, type GatewayApi } from "./exchange.mjs";
export { frame } from "./exchange.mjs";

interface GatewayRoute {
  protocol: string;
  model: string;
  maxTokens: number;
  [key: string]: unknown;
}

let compiled: WebAssembly.Module | undefined;
let common: GatewayApi | undefined;
function instance(): GatewayApi {
  compiled ??= new WebAssembly.Module(readFileSync(new URL("../gateway.wasm", import.meta.url)));
  return new WebAssembly.Instance(compiled).exports as unknown as GatewayApi;
}
function utility(arg: unknown) {
  return run((common ??= instance()), 4, arg);
}
export const snapshotIntervalMs = (units: number) => (common ??= instance()).interval(units);
export const transport = (protocol: string, origin: string, auth?: string) =>
  utility({ op: "transport", protocol, origin, auth });
export const messageThinking = (mode: string | undefined, effort: string | undefined, limit: number) =>
  utility({ op: "thinking", mode, effort, limit });
// JSON.stringify silently maps NaN and Infinity to null. Preserve the
// distinction between omitted cache counts and invalid non-JSON counters.
export function responseTokens(response?: { usage?: { input_tokens_details?: { cached_tokens?: unknown } } }) {
  const cached = response?.usage?.input_tokens_details?.cached_tokens;
  if (typeof cached === "number" && !Number.isFinite(cached)) return;
  return utility({ op: "tokens", response }) ?? undefined;
}
export const allowedResponseEvent = (event: object, tools: readonly object[]) =>
  utility({ op: "allowed", event, tools });
export const providerFailure = (status: number, body?: unknown) => utility({ op: "failure", status, body });
export const workerMessages = (messages: unknown) => utility({ op: "workerMessages", messages });
export const discoverModels = (data: unknown[]) => utility({ op: "catalog", data });
export const capabilities = () => utility({ op: "capabilities" });

export function createGateway(route: GatewayRoute) {
  return gateway(instance(), route);
}
export function decodeMessages(names: Iterable<string> = []) {
  const api = instance();
  run(api, 0, { seed: randomUUID(), names: [...names] });
  return reader(api, () => {});
}

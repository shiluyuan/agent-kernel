// Only data crosses the ABI. The module has no imports or network access.
// Share compiled code, never a turn's mutable memory or tool history.
import { readFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

import { gateway, reader, run } from "./exchange.mjs";
export { frame } from "./exchange.mjs";

let compiled, common;
function instance() {
  compiled ??= new WebAssembly.Module(readFileSync(new URL("gateway.wasm", import.meta.url)));
  return new WebAssembly.Instance(compiled).exports;
}
function utility(arg) {
  return run((common ??= instance()), 4, arg);
}
export const snapshotIntervalMs = (units) => (common ??= instance()).interval(units);
export const transport = (protocol, origin, auth) =>
  utility({ op: "transport", protocol, origin, auth });
export const messageThinking = (mode, effort, limit) =>
  utility({ op: "thinking", mode, effort, limit });
// JSON.stringify silently maps NaN and Infinity to null. Preserve the
// distinction between omitted cache counts and invalid non-JSON counters.
export function responseTokens(response) {
  const cached = response?.usage?.input_tokens_details?.cached_tokens;
  if (typeof cached === "number" && !Number.isFinite(cached)) return;
  return utility({ op: "tokens", response }) ?? undefined;
}
export const allowedResponseEvent = (event, tools) => utility({ op: "allowed", event, tools });
export const providerFailure = (status, body) => utility({ op: "failure", status, body });
export const workerMessages = (messages) => utility({ op: "workerMessages", messages });
export const discoverModels = (data) => utility({ op: "catalog", data });
export const capabilities = () => utility({ op: "capabilities" });

export function createGateway(route) {
  return gateway(instance(), route);
}
export function decodeMessages(names = []) {
  const api = instance();
  run(api, 0, { seed: randomUUID(), names: [...names] });
  return reader(api, () => {});
}

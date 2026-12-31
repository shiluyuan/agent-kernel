import { readFileSync } from "node:fs";

// One compiled module per feature. Mutable schedulers, DAGs and circuits need
// private memory. Stateless, synchronous calls may reuse the shared instance.
type DecisionApi = WebAssembly.Exports & {
  memory: WebAssembly.Memory;
  decision_input(bytes: number): number;
  decision_run(): number;
  decision_length(): number;
};
export type PolicyResult = {
  value?: unknown;
  range?: string;
  code?: string;
  error?: string;
  type?: string;
  message?: string;
  // The policy schema is generated per domain. Keep this explicit boundary
  // typed until each generated domain contract has its own discriminated type.
  [key: string]: any;
};

const modules = new Map<string, WebAssembly.Module>(),
  shared = new Map<string, DecisionApi>();
export function newPolicy(name = "kernel"): DecisionApi {
  if (!modules.has(name)) {
    const url = new URL(`./${name}-policy.wasm`, import.meta.url);
    modules.set(name, new WebAssembly.Module(readFileSync(url)));
  }
  return new WebAssembly.Instance(modules.get(name)!).exports as DecisionApi;
}
export function policy(name = "kernel"): DecisionApi {
  if (!shared.has(name)) shared.set(name, newPolicy(name));
  return shared.get(name)!;
}

// No callbacks during a decision. Finish serializing before acquiring the
// buffer, then copy the result before any caller code can run again.
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

function run(api: DecisionApi, domain: string, op: string, arg: unknown): PolicyResult {
  const bytes = encoder.encode(JSON.stringify([domain, op, arg]));
  const at = api.decision_input(bytes.byteLength);
  if (!at) throw RangeError("Kernel decision exceeds input limit");
  new Uint8Array(api.memory.buffer, at, bytes.byteLength).set(bytes);
  const ptr = api.decision_run();
  if (!ptr) throw TypeError("Invalid kernel decision");
  const view = new Uint8Array(api.memory.buffer, ptr, api.decision_length());
  return JSON.parse(decoder.decode(view)) as PolicyResult;
}

// A Wasm trap skips Rust destructors. Never reuse a trapped RefCell or
// retain an unusually large scratch heap for the lifetime of the process.
// Only stateless calls share this instance. Stateful calls never restart.
export function decide(domain: string, op: string, arg: unknown): PolicyResult {
  const api = policy();
  try {
    return run(api, domain, op, arg);
  } catch (error) {
    if (error instanceof WebAssembly.RuntimeError && shared.get("kernel") === api)
      shared.delete("kernel");
    throw error;
  } finally {
    if (api.memory.buffer.byteLength > 16 * 1024 * 1024 && shared.get("kernel") === api)
      shared.delete("kernel");
  }
}
export function createDecider(domain: string): (op: string, arg: unknown) => PolicyResult {
  const api = newPolicy();
  return (op, arg) => run(api, domain, op, arg);
}

import { spawn, type ChildProcess } from "node:child_process";
import { decide, createDecider, type PolicyResult } from "../rust-policy.mjs";
export const preflight = Symbol("kernel pool preview");
export const connect = Symbol("kernel pool admission");
export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type RuntimeFacts = Record<string, unknown>;
export type RuntimePoolLike = {
  [connect]?: (request: RuntimeFacts) => Promise<unknown>;
};

export function openRuntime(pool: RuntimePoolLike | null | undefined, request: RuntimeFacts): Promise<unknown> {
  if (!pool?.[connect]) throw TypeError("Expected a Kernel runtime pool");
  return pool[connect](request);
}

export function spawnWorker(
  binary: string,
  config: string,
  env: NodeJS.ProcessEnv,
  argv: string[] = ["serve", "--stdio", "--config", config],
): ChildProcess {
  return spawn(binary, argv, { env, stdio: ["pipe", "pipe", "ignore"] });
}

export function freezeDeep<T>(value: T): T {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const nested of Object.values(value as Record<string, unknown>)) freezeDeep(nested);
  return Object.freeze(value);
}

// Only projected facts may cross this boundary. The Rust result preserves
// the public error class and any machine-readable runtime code.
export function checked<T = unknown>(
  op: string,
  facts: RuntimeFacts,
  ErrorType: ErrorConstructor = TypeError,
): T {
  const result: PolicyResult = decide("node", op, facts);
  if (result?.range) throw RangeError(result.range);
  if (result?.code) throw Object.assign(Error(result.error), { code: result.code });
  if (result?.error) throw new ErrorType(result.error);
  return result as T;
}

let contract: PolicyResult | undefined;
export function wire(): PolicyResult {
  return contract ??= freezeDeep(decide("node", "wire", null));
}

export function identifier(value: unknown, message: string, max = 512): string {
  if (typeof value !== "string" || !value.trim() || value.length > max) throw TypeError(message);
  return value;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);
export const plainRecord = (v: unknown): v is Record<string, unknown> =>
  isRecord(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

// A private policy instance owns all mutable decisions for this object.
// Process handles, callbacks and raw routes stay on the adapter side.
export function controller(
  domain: string,
  prefix = "",
  failure: (code: string, message?: string) => Error & { code?: string } = (code, message = code) =>
  Object.assign(Error(message), { code })) {
  const decide = createDecider(domain);
  return (op: string, input?: unknown): PolicyResult => {
    const result: PolicyResult = decide(prefix + op, input);
    if (result?.range) throw RangeError(result.range);
    if (result?.type) throw TypeError(result.type);
    if (result?.error) {
      const { error, message, ...details } = result;
      throw Object.assign(failure(error, message), details);
    }
    return result;
  };
}

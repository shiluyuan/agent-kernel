// Rust-owned runtime pool facade.
//
// Runtime admission, worker processes, multiplexed channels, queueing,
// cancellation and drain live in the Host Supervisor. This module keeps only
// validation and the public symbols required by Node callers.
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { checked, connect, preflight } from "./runtime-connection.mjs";
import { createRuntimeSupervisorPool } from "./runtime-supervisor.mjs";
import { executionTimeoutSeconds, serverChannelReserve, serverLimits } from "../../protocol.generated.mjs";
import type { RuntimeFacts, RuntimePoolLike } from "./runtime-connection.mjs";

export type RuntimeMode = "ephemeral" | "session" | "shared";
export type RuntimePoolOptions = {
  hostBinary?: string;
  distribution?: string;
  db?: string;
  env?: NodeJS.ProcessEnv;
  maxSessions?: number;
  maxPerOwner?: number;
  maxActive?: number;
  maxPending?: number;
  idleMs?: number;
  modes?: Record<string, RuntimeMode>;
  [key: string]: unknown;
};

export function error(code: string, message = code): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

export function workerExecutionMs(value: unknown, message = "Invalid runtime pool limit"): number {
  const { min, max, default: fallback } = executionTimeoutSeconds;
  const seconds = value ?? fallback;
  if (!Number.isSafeInteger(seconds) || seconds < min || seconds > max)
    throw RangeError(message);
  return seconds * 1000;
}

/** Validate generated limits synchronously before starting a Host process. */
export function configuration(options: RuntimePoolOptions = {}, server = false): unknown {
  const values: Record<string, number | null> = {};
  const keys = server ? Object.keys(options) : [...Object.keys(serverLimits), "maxPerOwner"];
  for (const key of keys) {
    if (server && !Object.hasOwn(serverLimits, key))
      throw TypeError("Unknown server option " + key);
    if (!server && key === "idleRssMiB") continue;
    const value = options[key];
    if (value !== undefined) values[key] = typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  }
  return checked(server ? "server" : "pool", values, RangeError);
}

function validateModes(modes: RuntimePoolOptions["modes"]): void {
  if (modes === undefined) return;
  if (!modes || typeof modes !== "object" || Array.isArray(modes))
    throw TypeError("Runtime modes must be an object");
  const supported: Record<string, number> = { codex: 2, dsh: 2, claude: 1 };
  for (const [backend, mode] of Object.entries(modes)) {
    if (!Object.hasOwn(supported, backend) || !["ephemeral", "session", "shared"].includes(mode))
      throw RangeError("Unsupported runtime mode " + backend);
    if (["ephemeral", "session", "shared"].indexOf(mode) > supported[backend])
      throw RangeError("Runtime mode widens " + backend);
  }
}

function hostBinaryFor(request: RuntimeFacts, options: RuntimePoolOptions): string {
  const worker = resolve(String(request.binary));
  const candidates = [
    options.hostBinary,
    process.env.AGENT_KERNEL_HOST,
    join(dirname(worker), "agent-kernel-host"),
    join(dirname(dirname(worker)), "bin", "agent-kernel-host"),
    join(dirname(import.meta.dirname), "..", "crates/agent-kernel-host/target/release/agent-kernel-host"),
    join(process.cwd(), "crates/agent-kernel-host/target/release/agent-kernel-host"),
  ].filter((value): value is string => typeof value === "string" && value.length > 0).map(value => resolve(value));
  return candidates.find(existsSync) ?? candidates[0];
}

function workerLimits(options: RuntimePoolOptions): Record<string, number> {
  return Object.fromEntries(
    Object.entries(serverLimits as Record<string, { default: number | null }>)
      .map(([name, rule]) => [name, options[name] ?? rule.default] as const)
      .filter(([, value]) => value !== null),
  ) as Record<string, number>;
}

function modeOverrides(options: RuntimePoolOptions): Record<string, RuntimeMode> | undefined {
  if (!options.modes) return undefined;
  const result: Record<string, RuntimeMode> = {};
  for (const [backend, mode] of Object.entries(options.modes)) result[backend] = mode;
  return result;
}

/** Create a pool whose lifecycle and scheduling are owned by Rust. */
export function createRuntimePool(options: RuntimePoolOptions = {}): RuntimePoolLike & { stats: () => any; close: () => Promise<void> } {
  configuration(options);
  validateModes(options.modes);
  const limits = workerLimits(options);
  const modes = modeOverrides(options);
  const maxActive = limits.maxActive + limits.maxPending + serverChannelReserve;
  const maxSessions = options.maxSessions ?? Math.max(1024, maxActive);
  let supervisor;
  let closed = false;

  function get(request) {
    if (!supervisor) {
      const hostBinary = hostBinaryFor(request, options);
      if (!hostBinary || !existsSync(hostBinary)) {
        throw Object.assign(
          Error("Rust Host Supervisor binary is required for createRuntimePool"),
          { code: "RUNTIME_SUPERVISOR_UNAVAILABLE" },
        );
      }
      supervisor = createRuntimeSupervisorPool({
        hostBinary,
        distribution: options.distribution ?? dirname(dirname(hostBinary)),
        db: options.db,
        env: options.env,
        maxSessions,
        maxActive,
        idleMs: limits.idleMs,
        workerMode: "server",
        workerLimits: { ...limits, ...(options.maxPerOwner !== undefined && { maxPerOwner: options.maxPerOwner }), ...(modes && { modes }) },
      });
    }
    return supervisor;
  }

  const stats = () => {
    if (closed) {
      return {
        backend: "rust-supervisor", workers: 0, active: 0, pending: 0,
        idle: 0, retiring: 0, draining: true,
        queue: { waited: 0, totalWaitMs: 0, maxWaitMs: 0, timeouts: 0, overflows: 0 },
        launched: 0, reused: 0, unconfirmedExits: 0, closed: true, runtimes: [],
      };
    }
    const snapshot = supervisor?.statsSnapshot?.() ?? {
      backend: "rust-supervisor", workers: 0, active: 0, pending: 0,
      idle: 0, retiring: 0, draining: closed,
      queue: { waited: 0, totalWaitMs: 0, maxWaitMs: 0, timeouts: 0, overflows: 0 },
    };
    return {
      ...snapshot,
      launched: snapshot.launched ?? snapshot.workers ?? 0,
      reused: snapshot.reused ?? 0,
      unconfirmedExits: snapshot.unconfirmedExits ?? 0,
      closed,
      runtimes: snapshot.runtimes ?? [],
    };
  };

  return Object.freeze({
    async [connect](request) {
      if (closed) throw error("RUNTIME_CLOSED");
      return get(request)[connect](request);
    },
    async [preflight](request) {
      if (closed) throw error("RUNTIME_CLOSED");
      return get(request)[preflight](request);
    },
    stats,
    async close() {
      if (closed) return;
      closed = true;
      await supervisor?.close();
    },
  });
}

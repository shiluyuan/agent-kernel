// One trusted, immutable route. Admission, session affinity, engine selection
// and idle eviction are all performed by the Rust server after run.start.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  connect,
  createMultiplexWorker,
  runtimeLimit,
  workerExecutionMs,
} from "./runtime-pool.mjs";
import { serverChannelReserve, serverLimits } from "./protocol.generated.mjs";

function error(code) {
  return Object.assign(Error(code), { code });
}

export function kernelServer(
  createClient,
  { binary, config, env = {}, sessionOnly = false, ...options },
) {
  if (!binary || !config || typeof sessionOnly !== "boolean")
    throw TypeError(
      "Expected a kernel binary, configuration and optional sessionOnly flag",
    );
  const path = resolve(config);
  const bin = resolve(binary);
  const argv = ["server", "--stdio", "--config", path];
  if (sessionOnly) argv.push("--session-only");
  for (const [name, value] of Object.entries(options)) {
    if (!Object.hasOwn(serverLimits, name))
      throw TypeError("Unknown server option " + name);
    if (value === undefined) continue;
    runtimeLimit(name, value, "Invalid server limit " + name);
    argv.push(serverLimits[name].flag, String(value));
  }
  if (options.maxIdleWorkers > (options.maxWorkers ?? serverLimits.maxWorkers.default))
    throw RangeError("maxIdleWorkers cannot exceed maxWorkers");
  // A single startup read for the outer transport watchdog. No reads,
  // environment hashing or execution/history copies on subsequent turns.
  const seconds = JSON.parse(readFileSync(path, "utf8")).timeoutSeconds;
  const executionMs = workerExecutionMs(seconds, "Invalid timeoutSeconds");
  const route = { bin, path, env: { ...env }, executionMs };
  const capacity =
    (options.maxActive ?? serverLimits.maxActive.default) +
    (options.maxPending ?? serverLimits.maxPending.default) +
    serverChannelReserve;
  const exit = Promise.withResolvers();
  let worker, closing;
  const transport = {
    [connect]() {
      if (closing || worker?.retired) throw error("RUNTIME_CLOSED");
      worker ??= createMultiplexWorker(route, () => {}, exit.resolve, argv);
      if (worker.size >= capacity) throw error("RUNTIME_BUSY");
      return Object.assign(worker.open({}), { executionMs: route.executionMs });
    },
  };
  return Object.freeze({
    async createClient({
      commitEvent,
      invokeTool,
      requestTimeoutMs,
      toolTimeoutMs,
      closeTimeoutMs,
      ...extra
    }) {
      if (Object.keys(extra).length)
        throw TypeError("A server client cannot override its trusted route");
      return createClient({
        binary: bin,
        config: path,
        runtimePool: transport,
        commitEvent,
        invokeTool,
        requestTimeoutMs,
        toolTimeoutMs,
        closeTimeoutMs,
      });
    },
    close() {
      if (!closing) {
        closing = worker
          ? exit.promise.then((code) => {
              if (code !== 0) throw error("RUNTIME_EXIT_UNCONFIRMED");
            })
          : Promise.resolve();
        worker?.retire();
      }
      return closing;
    },
  });
}

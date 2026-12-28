import { kernelServer } from "./kernel-server.mjs";
import { bindSource, validateSource } from "./event-scope.mjs";
import { openRuntime } from "./runtime-pool.mjs";
export { createRuntimePool } from "./runtime-pool.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { dispatchHostTool } from "./host-tool.mjs";
import { stdioFrames } from "./worker-frames.mjs";
import { runtimeProfileOptions } from "./runtime-profile.mjs";
import { createRuntimeManager as createRuntimeManagerImpl } from "./runtime-manager.mjs";
export { createRuntimeProfile, runtimeProfileOptions } from "./runtime-profile.mjs";
export {
  exportAgentBundle,
  hashAgentBundle,
  previewAgentBundle,
  resolveAgentBundle,
  validateAgentBundle,
} from "./agent-bundle.mjs";
export { createCapabilityRegistry } from "./capability-registry.mjs";
export {
  assertEvidenceGate,
  evaluateEvidenceGate,
  normalizeEvidence,
  normalizeEvidenceGate,
  evidenceSchemaVersion,
} from "./evidence-gates.mjs";
export { createSessionResourceManager } from "./resource-manager.mjs";
export {
  createMcpCapabilitySnapshot,
  hashMcpCapabilitySnapshot,
  validateMcpCapabilitySnapshot,
} from "./mcp-snapshot.mjs";
export {
  builtinDrivers,
  createCanonicalEventLog,
  createDriverRegistry,
} from "./driver-spi.mjs";
export { createRouteMultiplexer, RuntimeRouteError } from "./runtime-route.mjs";

export class KernelCloseTimeoutError extends Error {
  constructor(lease, committed, acknowledged) {
    super("Kernel shutdown timed out; check the durable execution record");
    this.name = "KernelCloseTimeoutError";
    this.executionId = lease?.executionId;
    this.epoch = lease?.epoch;
    this.committedThrough = String(committed);
    this.acknowledgedThrough = String(acknowledged);
  }
}

/** One client owns one execution lease. commitEvent must return only after durable commit. */
export async function createKernelClient({
  binary,
  config,
  runtimePool, runtimeProfile, runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision, runtimeSignal,
  commitEvent,
  invokeTool,
  env = process.env,
  requestTimeoutMs = 20000,
  toolTimeoutMs,
  closeTimeoutMs = 20000,
}) {
  if (typeof commitEvent !== "function")
    throw Error("A durable commitEvent callback is required");
  if (!Number.isSafeInteger(requestTimeoutMs) ||
      requestTimeoutMs < 1 || requestTimeoutMs > 2147483647)
    throw RangeError("requestTimeoutMs must be a positive timer duration");
  if (
    !Number.isSafeInteger(closeTimeoutMs) ||
    closeTimeoutMs < 1 ||
    closeTimeoutMs > 2147483647
  )
    throw RangeError("closeTimeoutMs must be a positive timer duration");
  if (
    toolTimeoutMs !== undefined &&
    (!Number.isSafeInteger(toolTimeoutMs) || toolTimeoutMs < 1 || toolTimeoutMs > 86400000)
  )
    throw RangeError("toolTimeoutMs must be between 1 and 86400000");
  if (runtimeProfile !== undefined) {
    if (runtimeSpec !== undefined || runtimeOwnerId !== undefined || runtimeActorId !== undefined || runtimeRevision !== undefined)
      throw Error("Use runtimeProfile instead of individual runtime identity fields");
    ({ runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision } =
      runtimeProfileOptions(runtimeProfile));
  }
  const lifetime = new AbortController();
  const tools = new AbortController();
  const callbacks = new Map();
  const child = runtimePool ? await openRuntime(runtimePool, {
    binary, config, env, runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision, runtimeSignal,
  }) : spawn(binary, ["serve", "--stdio", "--config", config], {
    stdio: ["pipe", "pipe", "ignore"],
    env,
  });
  const pending = new Map();
  const inputReceipts = new Map(),
    receiptWaiters = new Set();
  function settleWaiters() {
    for (const waiter of receiptWaiters) {
      const state = inputReceipts.get(waiter.key);
      if (state || finished || failure)
        waiter.resolve({ state: state ?? "unconfirmed" });
    }
  }
  async function steerAndWait(expectedTurnId, input, clientRequestId) {
    await request("run.steer", {
      ...lease,
      expectedTurnId,
      input,
      clientRequestId,
    });
    const key = JSON.stringify([expectedTurnId, clientRequestId]);
    if (inputReceipts.has(key)) return { state: inputReceipts.get(key) };
    if (finished || failure) return { state: "unconfirmed" };
    let waiter, timer;
    try {
      return await new Promise((resolve) => {
        waiter = { key, resolve };
        receiptWaiters.add(waiter);
        timer = setTimeout(
          () => resolve({ state: "unconfirmed" }),
          requestTimeoutMs,
        );
      });
    } finally {
      clearTimeout(timer);
      receiptWaiters.delete(waiter);
    }
  }
  let next = 0,
    consumed = 0n,
    acknowledged = 0n,
    closePromise,
    chain = Promise.resolve(),
    lease,
    binding,
    closing = false,
    starting,
    watchdog,
    started = false,
    finished = false,
    failure;
  let done, fail;
  const completion = new Promise((yes, no) => {
    done = yes;
    fail = no;
  });
  completion.catch(() => {});
  const exited = once(child, "close").catch(() => {});
  function interruptTransport() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // A logical client never sends an OS signal to a shared worker.
    if (child.abandon) return child.abandon();
    child.kill("SIGTERM");
    const fallback = setTimeout(() => child.kill("SIGKILL"), 5000);
    fallback.unref();
    exited.then(() => clearTimeout(fallback));
  }
  const frames = child.frames ?? stdioFrames(child);
  const fatal = (e) => {
    if (failure) return;
    failure = e instanceof Error ? e : Error(String(e));
    for (const r of pending.values()) {
      clearTimeout(r.timer);
      r.reject(failure);
    }
    pending.clear();
    tools.abort(failure);
    lifetime.abort(failure);
    settleWaiters();
    fail(failure);
    frames.end();
  };
  child.once("error", fatal);
  child.stdin?.on("error", fatal);
  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const id = "h:" + String(++next);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("Kernel request timed out: " + method));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      frames.write({ jsonrpc: "2.0", id, method, params }).catch(fatal);
    });
  }
  function owns(v) {
    return (
      lease && lease.executionId === v.executionId && lease.epoch === v.epoch
    );
  }
  function receive(frame) {
    if (frame.jsonrpc !== "2.0") throw Error("Invalid worker frame");
    if (frame.method === "runtime.event") {
      const event = frame.params;
      if (!owns(event)) throw Error("Unexpected worker lease");
      const seq = validateSource(event, binding);
      if (event.type === "run.closed") tools.abort();
      chain = chain
        .then(async () => {
          if (failure) return;
          if (seq > consumed + 1n) throw Error("Gap in runtime event stream");
          // Call the store even on replay. It must compare content for an existing source key.
          await commitEvent(event, lifetime.signal);
          if (failure) return;
          consumed = consumed > seq ? consumed : seq;
          await request("events.ack", { ...lease, through: String(consumed) });
          acknowledged = consumed;
          if (event.type === "input.receipt") {
            const { nativeTurnId, clientRequestId, state } = event.data;
            inputReceipts.set(
              JSON.stringify([nativeTurnId, clientRequestId]),
              state,
            );
            settleWaiters();
          }
          if (event.type === "run.closed" && !finished) {
            finished = true;
            settleWaiters();
            done(event);
          }
        })
        .catch(fatal);
      return;
    }
    if (frame.method === "host.tool.cancelled") {
      const p = frame.params;
      if (!p || !owns(p)) throw Error("Unexpected tool cancellation lease");
      const active = callbacks.get(p.requestId);
      if (!active) return; // Already settled locally.
      if (active.callId !== p.callId) throw Error("Unexpected tool cancellation target");
      active.controller.abort();
      return;
    }
    if (frame.method === "host.tool.invoke") {
      if (callbacks.has(frame.id)) throw Error("Duplicate active callback");
      const controller = new AbortController();
      callbacks.set(frame.id, { controller, callId: frame.params?.callId });
      void dispatchHostTool(frame, {
        signal: AbortSignal.any([tools.signal, controller.signal]),
        owns,
        invokeTool,
        toolTimeoutMs,
        writeLine: frames.writeLine,
      }).finally(() => callbacks.delete(frame.id)).catch(fatal);
      return;
    }
    const r = pending.get(frame.id);
    if (!r) return;
    clearTimeout(r.timer);
    pending.delete(frame.id);
    if (frame.error) {
      const e = Error(frame.error.message);
      e.kind = frame.error.data?.kind;
      r.reject(e);
    } else r.resolve(frame.result);
  }
  (async () => {
    await frames.read(receive);
    if (!closing || pending.size)
      throw Error("Kernel exited before shutdown completed");
  })().catch(fatal);
  try {
    const hello = { versions: [1], requiredFeatures: ["durable-ack"] };
    try {
      await request("kernel.initialize", { ...hello, optionalFeatures: ["tool-cancel"] });
    } catch (error) {
      // Older v1 workers reject the new member before binding the connection.
      if (error.kind !== "invalid_params") throw error;
      await request("kernel.initialize", hello);
    }
  } catch (e) {
    fatal(e);
    // Preserve the request deadline even if a failed worker ignores EOF.
    // The pool still owns the worker slot until the OS confirms exit.
    interruptTransport();
    throw e;
  }
  return {
    pid: child.pid,
    completion,
    catalog: (policyRef, workspaceRef) =>
      request("kernel.catalog", { policyRef, workspaceRef }),
    getExtension: (scope, id) => request("extensions.get", { ...scope, id }),
    getSkill: (query) => request("extensions.skill", query),
    listExtensions: (query) => request("extensions.list", query),
    applyExtension: (scope, expectedRevision, change) =>
      request("extensions.apply", { ...scope, expectedRevision, change }),
    async preview(spec) {
      if (closing) throw Error("Kernel client is closing");
      child.check?.(spec);
      return request("run.preview", spec);
    },
    async start(spec) {
      if (closing) throw Error("Kernel client is closing");
      child.check?.(spec);
      binding = bindSource(binding, spec);
      lease = { executionId: binding.executionId, epoch: binding.epoch };
      // Rust enforces the execution deadline. An unresponsive worker may
      // never emit run.closed, so bound the wait outside that process too.
      if (child.executionMs && !watchdog) {
        watchdog = setTimeout(() => {
          fatal(Error("Kernel execution deadline exceeded without completion"));
          interruptTransport();
        }, child.executionMs + 12000);
        watchdog.unref();
        const clear = () => clearTimeout(watchdog);
        completion.then(clear, clear);
        exited.then(clear);
      }
      starting = request("run.start", spec);
      const ack = await starting;
      started = true;
      return ack;
    },
    replay: (after = "0") => request("events.replay", { ...lease, after }),
    async injectPrompt(input, clientRequestId = randomUUID()) {
      return request("run.inject", {
        ...lease,
        input,
        clientRequestId,
      });
    },
    steerAndWait,
    steer: (expectedTurnId, input, clientRequestId) =>
      request("run.steer", {
        ...lease,
        expectedTurnId,
        input,
        clientRequestId,
      }),
    cancel: (scope = "turn", clientRequestId = randomUUID()) =>
      request("run.cancel", { ...lease, scope, clientRequestId }).then((reply) => {
        tools.abort();
        return reply;
      }),
    answer: (requestId, answers, clientRequestId = randomUUID()) =>
      request("interaction.answer", {
        ...lease,
        requestId,
        answers,
        clientRequestId,
      }),
    resolveApproval: (requestId, optionId, clientRequestId = randomUUID()) =>
      request("approval.resolve", {
        ...lease,
        requestId,
        optionId,
        clientRequestId,
      }),
    close() {
      if (closePromise) return closePromise;
      closing = true;
      tools.abort();
      let timer;
      const deadline = new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new KernelCloseTimeoutError(
            lease,
            consumed,
            acknowledged,
          );
          fatal(error);
          interruptTransport();
          reject(error);
        }, closeTimeoutMs);
      });
      const shutdown = async () => {
        try {
          // A start already written to the worker may still be awaiting its receipt.
          await starting?.catch(() => {});
          if (started && !finished && !failure) {
            await request("run.cancel", {
              ...lease,
              scope: "session",
              clientRequestId: randomUUID(),
            });
            await completion;
          }
          await chain;
          if (!failure) await request("kernel.shutdown", {});
        } finally {
          frames.end();
          await exited;
          if (!failure && child.abandon && child.exitCode !== 0)
            throw Error("Kernel channel closed without acknowledgement");
        }
      };
      closePromise = Promise.race([deadline, shutdown()]).finally(() =>
        clearTimeout(timer),
      );
      return closePromise;
    },
  };
}

/** One Rust scheduler per immutable owner, route and credential revision. */
export function createKernelServer(options) {
  return kernelServer(createKernelClient, options);
}

/** Create a host-side RuntimeProfile lease manager backed by createKernelClient. */
export function createRuntimeManager(options = {}) {
  return createRuntimeManagerImpl({
    ...options,
    createClient: createKernelClient,
  });
}

export * from "./workflow.mjs";
export * from "./context.mjs";
export * from "./task-context/index.mjs";
export * from "./local-mcp/index.mjs";
export * from "./telemetry.mjs";
export * from "./provider.mjs";
export * from "./public-summary.mjs";
export * from "./process-recorder.mjs";
export * from "./portable-transcript.mjs";

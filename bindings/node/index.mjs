import { bindSource, validateSource } from "./event-scope.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";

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

/** One OS worker owns one execution lease. commitEvent must return only after durable commit. */
export async function createKernelClient({
  binary,
  config,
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
  const lifetime = new AbortController();
  const tools = new AbortController();
  const child = spawn(binary, ["serve", "--stdio", "--config", config], {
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
  const write = (frame) => writeLine(JSON.stringify(frame));
  const writeLine = (line) =>
    new Promise((resolve, reject) =>
      child.stdin.write(line + "\n", (e) =>
        e ? reject(e) : resolve(),
      ),
    );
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
    child.stdin.end();
  };
  child.once("error", fatal);
  child.stdin.on("error", fatal);
  function request(method, params) {
    if (failure) return Promise.reject(failure);
    const id = "h:" + String(++next);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(Error("Kernel request timed out: " + method));
      }, requestTimeoutMs);
      pending.set(id, { resolve, reject, timer });
      write({ jsonrpc: "2.0", id, method, params }).catch(fatal);
    });
  }
  function owns(v) {
    return (
      lease && lease.executionId === v.executionId && lease.epoch === v.epoch
    );
  }
  // A tool may already have committed externally. Never retry a timeout.
  async function handleTool({ id, params }) {
    if (tools.signal.aborted) return;
    if (!owns(params) || !invokeTool)
      return write({ jsonrpc: "2.0", id, result: { status: "denied", error: "Tool unavailable" } });
    const ctrl = new AbortController();
    const signal = AbortSignal.any([ctrl.signal, tools.signal]);
    let timer, result, onAbort;
    try {
      if (toolTimeoutMs !== undefined)
        timer = setTimeout(() => ctrl.abort(), toolTimeoutMs);
      // A host can ignore its signal. Retire this waiter anyway and ignore
      // any subsequent fulfillment or rejection of its underlying promise.
      const aborted = new Promise((resolve) => {
        onAbort = () => resolve(undefined);
        signal.addEventListener("abort", onAbort, { once: true });
      });
      result = await Promise.race([invokeTool(params, signal), aborted]);
    } catch {
      result = { status: "unknown", error: "Host tool failed" };
    } finally {
      clearTimeout(timer);
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    if (tools.signal.aborted) return;
    if (ctrl.signal.aborted)
      result = { status: "unknown", error: "Host tool deadline exceeded" };
    // Encode once. Cycles, unsupported values and oversized tool output must
    // not tear down the worker or cause a second invocation.
    try {
      const line = JSON.stringify({ jsonrpc: "2.0", id, result });
      if (Buffer.byteLength(line) <= 2 * 1024 * 1024) return writeLine(line);
    } catch {
      // The public error must not contain data from the private callback.
    }
    return write({
      jsonrpc: "2.0", id,
      result: { status: "unknown", error: "Tool result could not be encoded" },
    });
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
    if (frame.method === "host.tool.invoke") {
      void handleTool(frame).catch(fatal);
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
    let tail = Buffer.alloc(0);
    const max = 2 * 1024 * 1024;
    for await (const bytes of child.stdout) {
      const all = Buffer.concat([tail, bytes]);
      let from = 0,
        at;
      while ((at = all.indexOf(10, from)) >= 0) {
        if (at - from > max) throw Error("Worker frame too large");
        receive(JSON.parse(all.toString("utf8", from, at)));
        from = at + 1;
      }
      tail = all.subarray(from);
      if (tail.length > max) throw Error("Worker frame too large");
    }
    if (tail.length || !closing || pending.size)
      throw Error("Kernel exited before shutdown completed");
  })().catch(fatal);
  try {
    await request("kernel.initialize", {
      versions: [1],
      requiredFeatures: ["durable-ack"],
    });
  } catch (e) {
    fatal(e);
    await exited;
    throw e;
  }
  return {
    pid: child.pid,
    completion,
    catalog: (policyRef, workspaceRef) =>
      request("kernel.catalog", { policyRef, workspaceRef }),
    getExtension: (scope, id) => request("extensions.get", { ...scope, id }),
    listExtensions: (query) => request("extensions.list", query),
    applyExtension: (scope, expectedRevision, change) =>
      request("extensions.apply", { ...scope, expectedRevision, change }),
    async start(spec) {
      if (closing) throw Error("Kernel client is closing");
      binding = bindSource(binding, spec);
      lease = { executionId: binding.executionId, epoch: binding.epoch };
      starting = request("run.start", spec);
      const ack = await starting;
      started = true;
      return ack;
    },
    replay: (after = "0") => request("events.replay", { ...lease, after }),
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
          // EOF and SIGTERM both enter the Rust worker's native process-group cleanup.
          if (child.exitCode === null && child.signalCode === null) {
            child.kill("SIGTERM");
            const fallback = setTimeout(() => child.kill("SIGKILL"), 5000);
            fallback.unref();
            exited.then(() => clearTimeout(fallback));
          }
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
          child.stdin.end();
          await exited;
        }
      };
      closePromise = Promise.race([deadline, shutdown()]).finally(() =>
        clearTimeout(timer),
      );
      return closePromise;
    },
  };
}

export * from "./workflow.mjs";
export * from "./context.mjs";
export * from "./task-context/index.mjs";
export * from "./local-mcp/index.mjs";
export * from "./telemetry.mjs";

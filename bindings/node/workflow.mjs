import { createHash } from "node:crypto";

const outcomes = new Set(["succeeded", "failed", "cancelled", "unconfirmed"]);
const invalid = () => { throw new TypeError("Invalid workflow plan or snapshot"); };
function identifier(s) {
  if (typeof s !== "string" || !s.trim() || s.length > 512) invalid();
  return s;
}
function receipt(value) {
  if (!outcomes.has(value?.status)) invalid();
  if (value.resultRef === undefined) return { status: value.status };
  if (value.status !== "succeeded") invalid();
  return { status: value.status, resultRef: identifier(value.resultRef) };
}
function plan(id, version, steps) {
  identifier(id);
  identifier(version);
  if (!Array.isArray(steps) || steps.length === 0 || steps.length > 512) invalid();
  const byId = new Map(), order = [];
  let edges = 0;
  for (const { id: key, dependsOn = [] } of steps) {
    identifier(key);
    if (byId.has(key) || !Array.isArray(dependsOn) ||
        (edges += dependsOn.length) > 8192 || new Set(dependsOn).size !== dependsOn.length)
      invalid();
    const operationId = createHash("sha256")
      .update(JSON.stringify([id, version, key])).digest("hex");
    byId.set(key, { id: key, dependsOn: [...dependsOn], operationId, status: "pending" });
  }
  const visiting = new Set(), done = new Set();
  function visit(key) {
    if (done.has(key)) return;
    if (visiting.has(key) || !byId.has(key)) invalid();
    visiting.add(key);
    const step = byId.get(key);
    for (const dependency of step.dependsOn) visit(dependency);
    visiting.delete(key);
    done.add(key);
    order.push(step);
  }
  for (const key of byId.keys()) visit(key);
  return { byId, order };
}

function statusOf(rows, cancelled) {
  if (rows.some(s => s.status === "running" || s.status === "pending"))
    return cancelled ? "cancelling" : "running";
  if (rows.some(s => s.status === "unconfirmed")) return "unconfirmed";
  if (rows.some(s => s.status === "failed")) return "failed";
  if (rows.some(s => s.status === "cancelled")) return "cancelled";
  return "succeeded";
}

function restore(snapshot, id, version, byId, order) {
  if (snapshot?.schemaVersion !== 1 || snapshot.id !== id || snapshot.version !== version ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
      typeof snapshot.cancelled !== "boolean" ||
      !Array.isArray(snapshot.steps) || snapshot.steps.length !== order.length) invalid();
  for (const [i, step] of order.entries()) {
    const saved = snapshot.steps[i];
    if (saved?.id !== step.id || saved.operationId !== step.operationId ||
        !Array.isArray(saved.dependsOn) || saved.dependsOn.length !== step.dependsOn.length ||
        step.dependsOn.some((key, j) => saved.dependsOn[j] !== key)) invalid();
    if (outcomes.has(saved.status)) Object.assign(step, receipt(saved));
    else {
      if (!["running", "pending", "blocked"].includes(saved.status) || saved.resultRef !== undefined)
        invalid();
      step.status = saved.status;
    }
    const parents = step.dependsOn.map(k => byId.get(k).status);
    if (step.status === "pending") {
      if (snapshot.cancelled || parents.some(blocking)) invalid();
    } else if (step.status === "blocked") {
      if (!parents.some(blocking)) invalid();
    } else if (!(step.status === "cancelled" && snapshot.cancelled) &&
               parents.some(status => status !== "succeeded")) invalid();
  }
  if (statusOf(order, snapshot.cancelled) !== snapshot.status) invalid();
}
const blocking = status => !["succeeded", "running", "pending"].includes(status);

/** Host scheduler. Only the single writer in pump() changes and commits the DAG. */
export function createWorkflow({
  id, version, steps, run, save, resume, reconcile, concurrency = 4, cancelTimeoutMs = 30_000,
}) {
  if (typeof run !== "function" || typeof save !== "function" ||
      (reconcile !== undefined && typeof reconcile !== "function")) invalid();
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64 ||
      !Number.isSafeInteger(cancelTimeoutMs) || cancelTimeoutMs < 1 || cancelTimeoutMs > 2_147_483_647)
    throw new RangeError("Invalid workflow concurrency or cancelTimeoutMs");
  const { byId, order } = plan(id, version, steps);
  if (resume !== undefined) restore(resume, id, version, byId, order);
  let cancelled = resume?.cancelled ?? false, stopping = false;
  function snapshot(revision) {
    if (!Number.isSafeInteger(revision)) throw new RangeError("Workflow revision exhausted");
    return Object.freeze({
      schemaVersion: 1, id, version, revision, cancelled, status: statusOf(order, cancelled),
      steps: Object.freeze(order.map(step => Object.freeze({
        ...step, dependsOn: Object.freeze([...step.dependsOn]),
      }))),
    });
  }
  let committed = snapshot(resume?.revision ?? 0);
  const active = new Map(), results = [];
  const check = new Set(reconcile ? order.filter(s =>
    s.status === "running" || s.status === "unconfirmed") : []);
  let wake, finished = false;
  function cancel() {
    if (stopping || finished) return;
    // A final result is immutable even while its last save is still in flight.
    if (!active.size && !check.size &&
        !order.some(s => s.status === "pending" || s.status === "running")) return;
    stopping = true;
    for (const ctrl of active.values()) ctrl.abort();
    wake?.();
  }
  async function launch(step, callback) {
    const ctrl = new AbortController();
    active.set(step.id, ctrl);
    const { signal } = ctrl;
    let timer, onAbort;
    const uncertain = { status: "unconfirmed" };
    const timeout = new Promise(resolve => {
      onAbort = () => { timer = setTimeout(() => resolve(uncertain), cancelTimeoutMs); };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    let outcome;
    try {
      const job = callback({
        id: step.id, operationId: step.operationId, signal,
        dependencies: step.dependsOn.map(key => {
          const { id, operationId, resultRef } = byId.get(key);
          return { id, operationId, resultRef };
        }),
      });
      outcome = receipt(await Promise.race([job, timeout]));
    } catch {
      // A transport failure can arrive after an external commit.
      outcome = uncertain;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
    results.push({ step, outcome });
    wake?.();
  }
  async function pump() {
    let dirty = false;
    for (const step of order) {
      if (step.status === "running") {
        step.status = "unconfirmed";
        dirty = true;
      }
    }
    try {
      while (true) {
        if (stopping && !cancelled) cancelled = dirty = true;
        while (results.length) {
          const { step, outcome } = results.shift();
          active.delete(step.id);
          if (step.status !== outcome.status) {
            Object.assign(step, outcome);
            dirty = true;
          }
        }
        const batch = [];
        for (const step of order) {
          if (step.status !== "pending" && step.status !== "blocked") continue;
          const parents = step.dependsOn.map(k => byId.get(k).status);
          const next = cancelled ? "cancelled" : parents.some(blocking) ? "blocked" : "pending";
          if (step.status !== next) {
            step.status = next;
            dirty = true;
          }
          if (step.status === "pending" && active.size + batch.length < concurrency &&
              parents.every(status => status === "succeeded")) {
            step.status = "running";
            dirty = true;
            batch.push(step);
          }
        }
        // Persist admission before starting any effect. A failed CAS stops all new work.
        if (dirty) {
          const next = snapshot(committed.revision + 1);
          if (await save(next, committed.revision) === false)
            throw new Error("Workflow snapshot conflict");
          committed = next;
          dirty = false;
        }
        for (const step of batch) {
          if (stopping) {
            step.status = "cancelled";
            dirty = true;
          } else void launch(step, run);
        }
        for (const step of check) {
          if (active.size >= concurrency || stopping) break;
          check.delete(step);
          void launch(step, reconcile);
        }
        if (dirty || results.length || (stopping && !cancelled)) continue;
        if (!active.size) return committed;
        await new Promise(resolve => { wake = resolve; });
        wake = undefined;
      }
    } finally {
      finished = true;
      for (const ctrl of active.values()) ctrl.abort();
    }
  }
  const completion = Promise.resolve().then(pump);
  completion.catch(() => {});
  return { completion, cancel, snapshot: () => committed };
}

/** Own a fresh client until the worker confirms its terminal state and exits. */
export async function runWorkflowWorker(signal, client, execution) {
  let closing;
  const close = () => {
    closing ??= Promise.resolve().then(() => client.close());
    closing.catch(() => {});
  };
  signal.addEventListener("abort", close, { once: true });
  let status = "unconfirmed";
  try {
    if (signal.aborted) status = "cancelled";
    else {
      await client.start(execution);
      const event = await client.completion;
      if (event.type === "run.closed" && event.executionId === execution.executionId &&
          event.epoch === execution.epoch && event.sessionId === execution.sessionId &&
          event.runId === execution.runId && event.data.cleanup === "confirmed" &&
          outcomes.has(event.data.outcome)) status = event.data.outcome;
    }
  } catch {
    // Includes lost start responses and interrupted executions.
  } finally {
    signal.removeEventListener("abort", close);
    close();
    try { await closing; } catch { status = "unconfirmed"; }
  }
  return { status };
}

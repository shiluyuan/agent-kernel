import { outcomes, invalid, receipt, fields, plan, statusOf, route, restore, extend, decisionFor } from "./workflow-plan.mjs";

/** Host scheduler. Only the single writer in pump() changes and commits the DAG. */
export function createWorkflow(options) {
  fields(options, ["id", "version", "steps", "run", "save", "resume", "extendFrom", "reconcile", "concurrency",
    "cancelTimeoutMs", "planVersion", "approvalDecision", "maxSteps", "maxCost", "deadlineMs"], "options");
  const { id, version, run, save, resume, reconcile, concurrency = 4, cancelTimeoutMs = 30_000,
    approvalDecision, maxSteps = 512, maxCost = Number.MAX_SAFE_INTEGER, deadlineMs } = options;
  if (typeof run !== "function" || typeof save !== "function" ||
      (reconcile !== undefined && typeof reconcile !== "function")) invalid();
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64 ||
      !Number.isSafeInteger(cancelTimeoutMs) || cancelTimeoutMs < 1 || cancelTimeoutMs > 2_147_483_647)
    throw new RangeError("Invalid workflow concurrency or cancelTimeoutMs");
  const graph = plan(options);
  const { byId, order, gates, planHash } = graph;
  const previous = options.extendFrom === undefined ? undefined : extend(options, graph);
  if (resume !== undefined) restore(resume, options, graph);
  const decision = decisionFor(approvalDecision, resume, graph);
  let cancelled = resume?.cancelled ?? false, stopping = false;
  let stopReason = resume?.stopReason;
  // Charge admissions, including unresolved receipts. A cancelled plan can
  // only reconcile existing work, never use freed capacity for another run.
  let admitted = 0, reserved = 0;
  for (const step of order) {
    if (["running", "succeeded", "failed", "unconfirmed"].includes(step.status) ||
        (step.status === "cancelled" && !cancelled && step.approval !== "denied")) {
      admitted++;
      reserved += step.cost ?? 0;
    }
  }
  if (admitted > maxSteps || reserved > maxCost) invalid();
  function snapshot(revision) {
    if (!Number.isSafeInteger(revision)) throw new RangeError("Workflow revision exhausted");
    return Object.freeze({
      schemaVersion: 1, id, version, revision, cancelled, status: statusOf(order, cancelled),
      ...(planHash && { planVersion: 2, planHash }),
      ...(stopReason && { stopReason }),
      steps: Object.freeze(order.map(step => Object.freeze({ ...step }))),
    });
  }
  let committed = previous ?? snapshot(resume?.revision ?? 0);
  const active = new Map(), results = [];
  const check = new Set(reconcile ? order.filter(s =>
    s.status === "running" || s.status === "unconfirmed") : []);
  let wake, deadlineTimer, finished = false;
  function stop(reason) {
    if (stopping || finished) return;
    // A final result is immutable even while its last save is still in flight.
    if (!active.size && !check.size &&
        !order.some(s => s.status === "pending" || s.status === "running")) return;
    stopping = true;
    stopReason ??= reason;
    for (const ctrl of active.values()) ctrl.abort();
    wake?.();
  }
  function cancel() { stop(); }
  function checkDeadline() {
    if (!cancelled && deadlineMs !== undefined && Date.now() >= deadlineMs) stop("deadline");
  }
  function armDeadline() {
    if (deadlineMs === undefined || cancelled || finished || stopping) return;
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) stop("deadline");
    else deadlineTimer = setTimeout(armDeadline, Math.min(remaining, 2_147_483_647));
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
        ...(planHash && { sourceId: step.sourceId, iteration: step.iteration }),
        dependencies: step.dependsOn.map(key => {
          const { id, operationId, resultRef, status } = byId.get(key);
          return { id, operationId, resultRef, ...(planHash && { status }) };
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
    armDeadline();
    let dirty = false;
    for (const step of order) {
      if (step.status === "running") {
        step.status = "unconfirmed";
        dirty = true;
      }
    }
    try {
      while (true) {
        checkDeadline();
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
        let exhausted;
        for (const step of order) {
          if (step.status !== "pending" && step.status !== "blocked") continue;
          const eligibility = route(step, byId);
          const next = cancelled ? "cancelled" : eligibility === "ready" ? "pending" : eligibility;
          if (step.status !== next) {
            step.status = next;
            delete step.approval;
            dirty = true;
          }
          if (cancelled || eligibility !== "ready") continue;
          if (gates.has(step.id) && !step.approval) {
            step.approval = "pending";
            dirty = true;
          }
          if (active.size + batch.length >= concurrency || exhausted) continue;
          if (step === decision?.step && decision.decision === "deny") {
            step.approval = "denied";
            step.decisionRevision = committed.revision;
            step.status = "cancelled";
            dirty = true;
            continue;
          }
          if (admitted >= maxSteps) exhausted = "step-limit";
          else if (reserved + (step.cost ?? 0) > maxCost) exhausted = "cost-limit";
          if (exhausted) continue;
          if (step.approval === "pending") {
            if (step !== decision?.step) continue;
            step.approval = "approved";
            step.decisionRevision = committed.revision;
          }
          step.status = "running";
          admitted++;
          reserved += step.cost ?? 0;
          dirty = true;
          batch.push(step);
        }
        // Never skip an expensive eligible step to dispatch a later cheaper
        // one. Let already admitted work settle before closing the plan.
        if (exhausted && !active.size && !batch.length) {
          stop(exhausted);
          continue;
        }
        // Persist admission before starting any effect. A failed CAS stops all new work.
        if (dirty) {
          const next = snapshot(committed.revision + 1);
          const saved = await save(next, committed.revision);
          if (saved === false || (planHash && saved !== true && saved !== undefined))
            throw new Error("Workflow snapshot conflict");
          committed = next;
          dirty = false;
        }
        checkDeadline();
        for (const step of batch) {
          if (stopping) {
            step.status = "cancelled";
            dirty = true;
          } else {
            void launch(step, run);
            checkDeadline();
          }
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
      clearTimeout(deadlineTimer);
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

import { outcomes, invalid, receipt, fields, plan, statusOf, statuses, approvals, restore, extend, decisionFor } from "./workflow-plan.mjs";

/** Host scheduler. Only the single writer in pump() changes and commits the DAG. */
export function createWorkflow(options) {
  fields(options, ["id", "version", "steps", "run", "save", "resume", "extendFrom", "reconcile", "concurrency",
    "cancelTimeoutMs", "planVersion", "approvalDecision", "maxSteps", "maxCost", "deadlineMs"], "options");
  const { id, version, run, save, resume, reconcile, concurrency = 4, cancelTimeoutMs = 30_000,
    approvalDecision, deadlineMs } = options;
  if (typeof run !== "function" || typeof save !== "function" ||
      (reconcile !== undefined && typeof reconcile !== "function")) invalid();
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 64 ||
      !Number.isSafeInteger(cancelTimeoutMs) || cancelTimeoutMs < 1 || cancelTimeoutMs > 2_147_483_647)
    throw new RangeError("Invalid workflow concurrency or cancelTimeoutMs");
  const graph = plan(options);
  const { byId, order, api, index, planHash } = graph;
  const previous = options.extendFrom === undefined ? undefined : extend(options, graph);
  if (resume !== undefined) restore(resume, options, graph);
  const decision = decisionFor(approvalDecision, resume, graph);
  let cancelled = resume?.cancelled ?? false, stopping = false;
  let stopReason = resume?.stopReason;
  function snapshot(revision) {
    if (!Number.isSafeInteger(revision)) throw new RangeError("Workflow revision exhausted");
    return Object.freeze({
      schemaVersion: 1, id, version, revision, cancelled, status: statusOf(graph, cancelled),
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
    api.wf_recover();
    function settle(step, status) {
      if (!api.wf_settle(index.get(step.id), statuses.indexOf(status))) invalid();
    }
    try {
      while (true) {
        checkDeadline();
        if (stopping && !cancelled) cancelled = dirty = true;
        while (results.length) {
          const { step, outcome } = results.shift();
          active.delete(step.id);
          settle(step, outcome.status);
          if (step.status !== outcome.status) {
            Object.assign(step, outcome);
            dirty = true;
          }
        }
        const batch = [];
        const limit = api.wf_advance(cancelled, concurrency - active.size,
          decision?.index ?? -1, decision?.allow ?? false);
        const exhausted = [undefined, "step-limit", "cost-limit"][limit];
        // Materialize proposals only. Dispatch still waits for save() below.
        for (const step of order) {
          const i = index.get(step.id);
          const status = statuses[api.wf_state(i)], approval = approvals[api.wf_approval(i)];
          if (status !== step.status) {
            if (status === "running") batch.push(step);
            step.status = status;
            dirty = true;
          }
          if (approval !== step.approval) {
            if (approval === undefined) delete step.approval;
            else step.approval = approval;
            if (approval === "approved" || approval === "denied") step.decisionRevision = committed.revision;
            dirty = true;
          }
        }
        // Never skip an expensive eligible step to dispatch a later cheaper
        // one. Let already admitted work settle before closing the plan.
        // Reconciliation queries already charged operations, even when the
        // next new admission would exceed the remaining budget.
        if (exhausted && !check.size && !active.size && !batch.length) {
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
            settle(step, "cancelled");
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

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
// JavaScript imports get the same closed vocabulary as typed plans. Validate
// every node (even unreachable ones) before creating the scheduler promise.
function fields(value, allowed, label) {
  if (!value || typeof value !== "object" ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
  for (const key of Reflect.ownKeys(value)) {
    if (!allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"))
      throw new TypeError(`Invalid workflow ${label}: unsupported field ${String(key)}`);
  }
}
function list(values, max) {
  if (!Array.isArray(values) || values.length > max ||
      Object.getPrototypeOf(values) !== Array.prototype ||
      Reflect.ownKeys(values).length !== values.length + 1) invalid();
  for (let i = 0; i < values.length; i++) {
    if (!Object.hasOwn(Object.getOwnPropertyDescriptor(values, i) ?? {}, "value")) invalid();
  }
}
function hash(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function condition(when, label) {
  if (when === undefined) return;
  fields(when, ["stepId", "outcome"], label);
  if (!["succeeded", "failed"].includes(when.outcome)) invalid();
  return Object.freeze({ stepId: identifier(when.stepId), outcome: when.outcome });
}
function plan({ id, version, steps, planVersion = 1, maxSteps, maxCost, deadlineMs }) {
  identifier(id);
  identifier(version);
  const controlled = planVersion === 2;
  if (!controlled && planVersion !== 1) invalid();
  for (const limit of [maxSteps, maxCost, deadlineMs]) {
    if (limit !== undefined && (!controlled || !Number.isSafeInteger(limit) || limit < 0)) invalid();
  }
  list(steps, 512);
  if (!steps.length) invalid();
  const byId = new Map(), order = [], gates = new Set(), sources = new Set();
  const allowed = ["id", "dependsOn"];
  if (controlled) allowed.push("approval", "when", "repeat", "cost");
  let edges = 0, totalCost = 0;
  for (const [index, raw] of steps.entries()) {
    const name = Object.getOwnPropertyDescriptor(raw ?? {}, "id")?.value;
    const label = `step ${typeof name === "string" ? name : index}`;
    fields(raw, allowed, label);
    const { id: sourceId, dependsOn = [], approval, repeat = 1, cost } = raw;
    identifier(sourceId);
    list(dependsOn, 8192);
    const when = condition(raw.when, label);
    if (new Set(dependsOn).size !== dependsOn.length ||
        (when && !dependsOn.includes(when.stepId)) ||
        (approval !== undefined && approval !== "manual") ||
        !Number.isSafeInteger(repeat) || repeat < 1 || repeat + byId.size > 512 ||
        (edges += repeat * dependsOn.length + repeat - 1) > 8192 ||
        ((maxCost !== undefined || cost !== undefined) && (!Number.isSafeInteger(cost) || cost < 0)) ||
        !Number.isSafeInteger(totalCost += repeat * (cost ?? 0)))
      throw new TypeError(`Invalid workflow ${label}: dependencies, condition, repeat, approval or cost`);
    sources.add(sourceId);
    let previous;
    for (let iteration = 1; iteration <= repeat; iteration++) {
      // Only the last iteration is visible as a dependency to other source nodes.
      const key = iteration === repeat ? sourceId : identifier(`${sourceId}#${iteration}`);
      if (byId.has(key)) invalid();
      const parents = Object.freeze(previous ? [...dependsOn, previous] : [...dependsOn]);
      const step = { id: key, dependsOn: parents };
      if (controlled) {
        Object.assign(step, { sourceId, iteration });
        if (when) step.when = when;
        if (cost !== undefined) step.cost = cost;
        if (approval === "manual") gates.add(key);
      }
      byId.set(key, step);
      previous = key;
    }
  }
  for (const { dependsOn } of steps)
    if (dependsOn?.some(key => !sources.has(key))) invalid();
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
  const planHash = controlled ? hash([2, id, version, maxSteps, maxCost, deadlineMs,
    order.map(step => [step, gates.has(step.id)])]) : undefined;
  for (const step of order) {
    step.operationId = controlled ? hash([2, planHash, step.id]) : hash([id, version, step.id]);
    step.status = "pending";
  }
  return { byId, order, gates, planHash };
}

function statusOf(rows, cancelled) {
  if (rows.some(s => s.status === "running" || s.status === "pending"))
    return cancelled ? "cancelling" : "running";
  if (rows.some(s => s.status === "unconfirmed")) return "unconfirmed";
  if (rows.some(s => s.status === "failed")) return "failed";
  if (rows.some(s => s.status === "cancelled")) return "cancelled";
  return "succeeded";
}

// Only a confirmed opposite outcome skips a route. Missing receipts block
// both routes until reconciliation. Skips propagate to the entire branch.
function route(step, byId) {
  let state = "ready";
  for (const key of step.dependsOn) {
    const { status } = byId.get(key);
    if (status === "skipped") return "skipped";
    if (step.when?.stepId === key && ["failed", "succeeded"].includes(status)) {
      if (status !== step.when.outcome) return "skipped";
    } else if (status === "pending" || status === "running") {
      if (state === "ready") state = "pending";
    } else if (status !== "succeeded") state = "blocked";
  }
  return state;
}
function restore(snapshot, { id, version, maxSteps, maxCost, deadlineMs }, graph) {
  const { byId, order, gates, planHash } = graph;
  const header = ["schemaVersion", "id", "version", "revision", "cancelled", "status", "steps"];
  const row = ["id", "operationId", "dependsOn", "resultRef", "status"];
  if (planHash) {
    header.push("planVersion", "planHash", "stopReason");
    row.push("sourceId", "iteration", "cost", "when", "approval", "decisionRevision");
  }
  fields(snapshot, header, "snapshot");
  list(snapshot.steps, 512);
  if (snapshot.schemaVersion !== 1 || snapshot.id !== id || snapshot.version !== version ||
      snapshot.planHash !== planHash || (planHash && snapshot.planVersion !== 2) ||
      !Number.isSafeInteger(snapshot.revision) || snapshot.revision < 1 ||
      typeof snapshot.cancelled !== "boolean" || snapshot.steps.length !== order.length) invalid();
  if (snapshot.stopReason !== undefined && (!snapshot.cancelled ||
      new Map([["step-limit", maxSteps], ["cost-limit", maxCost], ["deadline", deadlineMs]])
        .get(snapshot.stopReason) === undefined)) invalid();
  for (const [i, step] of order.entries()) {
    const saved = snapshot.steps[i];
    fields(saved, row, "snapshot step " + step.id);
    list(saved.dependsOn, 8192);
    const when = condition(saved.when, "snapshot condition");
    if (saved.id !== step.id || saved.operationId !== step.operationId ||
        saved.sourceId !== step.sourceId || saved.iteration !== step.iteration ||
        saved.cost !== step.cost || when?.stepId !== step.when?.stepId ||
        when?.outcome !== step.when?.outcome || saved.dependsOn.length !== step.dependsOn.length ||
        step.dependsOn.some((key, j) => saved.dependsOn[j] !== key)) invalid();
    const eligibility = route(step, byId);
    const { status, approval, decisionRevision } = saved;
    if (outcomes.has(status)) Object.assign(step, receipt(saved));
    else {
      if (saved.resultRef !== undefined) invalid();
      step.status = status;
    }
    const stopped = status === "cancelled" && snapshot.cancelled;
    if (status === "pending") {
      if (snapshot.cancelled || !["ready", "pending"].includes(eligibility)) invalid();
    } else if (status === "blocked" || status === "skipped") {
      if (eligibility !== status || (status === "blocked" && snapshot.cancelled)) invalid();
    } else if (!(outcomes.has(status) || status === "running") ||
               (!stopped && eligibility !== "ready")) invalid();
    if (gates.has(step.id) && eligibility === "ready" && !(stopped && approval === undefined)) {
      if (status === "pending") {
        if (approval !== "pending" || decisionRevision !== undefined) invalid();
      } else {
        if ((approval !== "approved" && !(status === "cancelled" && approval === "denied")) ||
            !Number.isSafeInteger(decisionRevision) || decisionRevision < 1 ||
            decisionRevision >= snapshot.revision) invalid();
        step.decisionRevision = decisionRevision;
      }
      step.approval = approval;
    } else if (approval !== undefined || decisionRevision !== undefined) invalid();
  }
  if (statusOf(order, snapshot.cancelled) !== snapshot.status) invalid();
}

// Only a host may supply the last committed snapshot. Recompute the old
// plan hash from the declared prefix, including all limits and the deadline.
// Each expanded plan has its own operation IDs. Retain the original receipt
// identity as resultRef, even when the host only returned a success status.
function extend(options, graph) {
  const { extendFrom: saved, steps, maxSteps, resume, reconcile, approvalDecision } = options;
  if (!graph.planHash || maxSteps === undefined || graph.order.length > maxSteps ||
      resume !== undefined || reconcile !== undefined || approvalDecision !== undefined ||
      steps.some(s => s.when !== undefined || s.approval !== undefined || s.repeat !== undefined))
    invalid();
  const prior = Object.getOwnPropertyDescriptor(saved ?? {}, "steps")?.value;
  list(prior, 512);
  const n = prior.length;
  if (!n || n >= steps.length) invalid();
  const prefix = plan({ ...options, steps: steps.slice(0, n) });
  restore(saved, options, prefix);
  if (saved.cancelled || saved.status !== "succeeded") invalid();
  for (const [i, step] of graph.order.entries()) {
    if (i >= n) {
      // The topological order guarantees that every path leads to an old receipt.
      if (!step.dependsOn.length) invalid();
      continue;
    }
    const original = prefix.order[i];
    if (original.id !== step.id || original.status !== "succeeded") invalid();
    step.status = "succeeded";
    step.resultRef = original.resultRef ?? original.operationId;
  }
  return Object.freeze({ ...saved, steps: Object.freeze(prefix.order.map(s => Object.freeze(s))) });
}

function decisionFor(value, resume, { byId, order }) {
  if (value === undefined) return;
  fields(value, ["operationId", "revision", "decision"], "approval decision");
  const step = order.find(s => s.operationId === value.operationId);
  if (!resume || resume.revision !== value.revision || step?.approval !== "pending" ||
      !["approve", "deny"].includes(value.decision) || order.some(s => s.status === "running" ||
        (s.status === "pending" && !s.approval && route(s, byId) === "ready")))
    invalid();
  return { step, decision: value.decision };
}

export { outcomes, invalid, receipt, fields, plan, statusOf, route, restore, extend, decisionFor };

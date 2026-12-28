import { createHash } from "node:crypto";
import { newPolicy } from "./rust-policy.mjs";

// Wire order of the private numeric workflow ABI. IDs, receipt references,
// signatures and storage revisions are opaque to the state machine.
const statuses = ["pending", "running", "succeeded", "failed", "cancelled", "unconfirmed", "skipped", "blocked"];
const approvals = [undefined, "pending", "approved", "denied"];

const outcomes = new Set(statuses.slice(2, 6));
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
  const api = newPolicy("workflow");
  const rows = Array.from(byId.values());
  const index = new Map(rows.map((step, i) => [step.id, i]));
  for (const step of rows) {
    api.wf_node(step.cost ?? 0, gates.has(step.id));
    for (const key of step.dependsOn)
      api.wf_edge(index.get(key), step.when?.stepId === key ? statuses.indexOf(step.when.outcome) : -1);
  }
  if (!api.wf_build(maxSteps ?? 512, maxCost ?? Number.MAX_SAFE_INTEGER)) invalid();
  for (let i = 0; i < rows.length; i++) order.push(rows[api.wf_order(i)]);
  const planHash = controlled ? hash([2, id, version, maxSteps, maxCost, deadlineMs,
    order.map(step => [step, gates.has(step.id)])]) : undefined;
  for (const step of order) {
    step.operationId = controlled ? hash([2, planHash, step.id]) : hash([id, version, step.id]);
    step.status = "pending";
  }
  return { byId, order, api, index, planHash };
}

function statusOf({ api }, cancelled) {
  const status = statuses[api.wf_status()];
  return cancelled && status === "running" ? "cancelling" : status;
}

function load({ api, order, index }, cancelled) {
  for (const step of order)
    if (!api.wf_load(index.get(step.id), statuses.indexOf(step.status), approvals.indexOf(step.approval))) invalid();
  if (!api.wf_restore(cancelled)) invalid();
}

function restore(snapshot, { id, version, maxSteps, maxCost, deadlineMs }, graph) {
  const { order, planHash } = graph;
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
    const { status, approval, decisionRevision } = saved;
    if (outcomes.has(status)) Object.assign(step, receipt(saved));
    else {
      if (saved.resultRef !== undefined) invalid();
      step.status = status;
    }
    if (approval !== undefined) step.approval = approval;
    if (approval === "approved" || approval === "denied") {
      if (!Number.isSafeInteger(decisionRevision) || decisionRevision < 1 ||
          decisionRevision >= snapshot.revision) invalid();
      step.decisionRevision = decisionRevision;
    } else if (decisionRevision !== undefined) invalid();
  }
  load(graph, snapshot.cancelled);
  if (statusOf(graph, snapshot.cancelled) !== snapshot.status) invalid();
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
  load(graph, false);
  return Object.freeze({ ...saved, steps: Object.freeze(prefix.order.map(s => Object.freeze(s))) });
}

function decisionFor(value, resume, { api, index, order }) {
  if (value === undefined) return;
  fields(value, ["operationId", "revision", "decision"], "approval decision");
  const step = order.find(s => s.operationId === value.operationId);
  if (!resume || resume.revision !== value.revision || !step ||
      !["approve", "deny"].includes(value.decision) || !api.wf_decision(index.get(step.id))) invalid();
  return { index: index.get(step.id), allow: value.decision === "approve" };
}

export { outcomes, invalid, receipt, fields, plan, statusOf, statuses, approvals, restore, extend, decisionFor };

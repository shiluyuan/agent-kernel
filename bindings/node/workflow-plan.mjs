import { hash as digest } from "node:crypto";
import { plainRecord, checked, wire, identifier as requireName } from "./runtime-connection.mjs";
import { newPolicy } from "./rust-policy.mjs";
// IDs and result references stay local. The standalone Rust engine receives
// numeric indices, version counters, flags and cost units only.
export const invalid = () => { throw new TypeError("Invalid workflow plan or snapshot"); };
export const identifier = value => requireName(value, "Invalid workflow plan or snapshot");
function number(value) {
    if (value === undefined)
        return -1;
    if (!Number.isSafeInteger(value) || value < 0)
        invalid();
    return value;
}
function fields(value, allowed, label) {
    if (!plainRecord(value))
        invalid();
    for (const key of Reflect.ownKeys(value)) {
        if (!allowed.includes(key) || !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), "value"))
            throw new TypeError(`Invalid workflow ${label}: unsupported field ${String(key)}`);
    }
}
function list(values, max) {
    if (!Array.isArray(values) || values.length > max ||
        Object.getPrototypeOf(values) !== Array.prototype ||
        Reflect.ownKeys(values).length !== values.length + 1)
        invalid();
    for (let i = 0; i < values.length; i++)
        if (!Object.hasOwn(Object.getOwnPropertyDescriptor(values, i) ?? {}, "value"))
            invalid();
}
const hash = value => digest("sha256", JSON.stringify(value));
function condition(when, label) {
    if (when === undefined)
        return;
    fields(when, wire().workflow.when, label);
    if (!wire().workflow.conditions.includes(when.outcome))
        invalid();
    return Object.freeze({ stepId: identifier(when.stepId), outcome: when.outcome });
}
export function plan(options) {
    const schema = wire().workflow, { statuses } = schema;
    const approvals = [undefined, ...schema.approvals], reasons = [undefined, ...schema.reasons];
    fields(options, schema.options, "options");
    const { id, version, steps, planVersion = 1, maxSteps, maxCost, deadlineMs, extendFrom, resume, approvalDecision, reconcile, concurrency = 4, cancelTimeoutMs = 30_000 } = options;
    const integer = n => Number.isSafeInteger(n) ? n : null;
    const rules = checked("workflow", {
        callbacks: typeof options.run === "function" && typeof options.save === "function" &&
            (reconcile === undefined || typeof reconcile === "function"),
        concurrency: integer(concurrency), timeout: integer(cancelTimeoutMs), version: integer(planVersion),
        limited: [maxSteps, maxCost, deadlineMs].some(v => v !== undefined),
        extending: extendFrom !== undefined, resuming: [resume, reconcile, approvalDecision].some(v => v !== undefined),
    });
    if (!rules)
        invalid();
    const { controlled } = rules;
    identifier(id);
    identifier(version);
    list(steps, 512);
    let prior;
    if (extendFrom !== undefined) {
        const old = Object.getOwnPropertyDescriptor(extendFrom ?? {}, "steps")?.value;
        list(old, 512);
        if (!old.length || old.length >= steps.length)
            invalid();
        // Recompute the prefix hash with the exact same version and limits.
        prior = plan({ ...options, steps: steps.slice(0, old.length), resume: extendFrom, extendFrom: undefined }).snapshot();
        if (prior.status !== "succeeded" || prior.cancelled)
            invalid();
    }
    const api = newPolicy("workflow");
    const sources = new Map();
    let remainingEdges = 8192;
    const definitions = steps.map((step, i) => {
        const name = Object.getOwnPropertyDescriptor(step ?? {}, "id")?.value;
        const label = `step ${typeof name === "string" ? name : i}`;
        fields(step, rules.step, label);
        const { id, dependsOn = [], approval, cost, repeat } = step;
        list(dependsOn, remainingEdges);
        remainingEdges -= dependsOn.length;
        if (approval !== undefined && approval !== "manual")
            invalid();
        sources.set(identifier(id), i);
        return { id, dependsOn, cost, repeat, when: condition(step.when, label), approval };
    });
    for (const step of definitions) {
        api.wf_node(number(step.cost), step.approval === "manual", number(step.repeat), sources.get(step.when?.stepId) ?? -1, statuses.indexOf(step.when?.outcome));
        for (const key of step.dependsOn)
            api.wf_edge(sources.get(key) ?? -1);
    }
    const size = api.wf_build(number(maxSteps), number(maxCost), number(deadlineMs), prior?.steps.length ?? 0);
    if (!size)
        invalid();
    const order = Array.from({ length: size }, (_, pos) => api.wf_order(pos));
    const rows = [], names = new Map();
    for (const i of order) {
        const { id: sourceId, when, cost, repeat = 1 } = definitions[api.wf_source(i)];
        const iteration = api.wf_iteration(i);
        const key = iteration === repeat ? sourceId : identifier(`${sourceId}#${iteration}`);
        if (names.has(key))
            invalid();
        const parents = Array.from({ length: api.wf_arity(i) }, (_, n) => rows[api.wf_parent(i, n)].id);
        const step = { id: key, dependsOn: Object.freeze(parents) };
        if (controlled) {
            Object.assign(step, { sourceId, iteration });
            if (when)
                step.when = when;
            if (cost !== undefined)
                step.cost = cost;
        }
        names.set(key, i);
        rows[i] = step;
    }
    const planHash = controlled ? hash([2, id, version, maxSteps, maxCost, deadlineMs,
        order.map(i => [rows[i], definitions[api.wf_source(i)].approval === "manual"])]) : undefined;
    for (const step of rows)
        step.operationId = hash(controlled ? [2, planHash, step.id] : [id, version, step.id]);
    const refs = [], saved = prior ?? resume;
    if (saved !== undefined) {
        fields(saved, rules.header, "snapshot");
        list(saved.steps, 512);
        if (saved.schemaVersion !== 1 || saved.id !== id || saved.version !== version ||
            (!prior && (saved.planHash !== planHash || saved.steps.length !== size)) ||
            (controlled && saved.planVersion !== 2) ||
            number(saved.revision) < 1 || typeof saved.cancelled !== "boolean")
            invalid();
        for (const [pos, entry] of saved.steps.entries()) {
            const i = order[pos], step = rows[i];
            fields(entry, rules.row, "snapshot step " + step.id);
            list(entry.dependsOn, 8192);
            const when = condition(entry.when, "snapshot condition");
            if (rules.fixed.some(key => entry[key] !== step[key]) ||
                when?.stepId !== step.when?.stepId || when?.outcome !== step.when?.outcome ||
                entry.dependsOn.length !== step.dependsOn.length ||
                step.dependsOn.some((key, j) => entry.dependsOn[j] !== key))
                invalid();
            if (entry.resultRef !== undefined)
                refs[i] = identifier(entry.resultRef);
            else if (prior)
                refs[i] = entry.operationId;
            if (!api.wf_load(i, statuses.indexOf(entry.status), approvals.indexOf(entry.approval), number(entry.decisionRevision), refs[i] !== undefined))
                invalid();
        }
    }
    let gate = -1;
    if (approvalDecision !== undefined) {
        fields(approvalDecision, schema.decision, "approval decision");
        gate = rows.findIndex(s => s.operationId === approvalDecision.operationId);
        if (!resume || resume.revision !== approvalDecision.revision || gate < 0 ||
            !schema.decisions.includes(approvalDecision.decision))
            invalid();
    }
    if (!api.wf_start(saved?.revision ?? -1, !!saved?.cancelled, reasons.indexOf(saved?.stopReason), concurrency, !!reconcile, gate, approvalDecision?.decision === "approve"))
        invalid();
    function snapshot() {
        const cancelled = !!api.wf_cancelled(), stopReason = reasons[api.wf_reason()];
        const status = statuses[api.wf_status()];
        return Object.freeze({
            schemaVersion: 1, id, version, revision: api.wf_revision(), cancelled,
            status: cancelled && status === "running" ? "cancelling" : status,
            ...(controlled && { planVersion: 2, planHash }),
            ...(stopReason && { stopReason }),
            steps: Object.freeze(order.map(i => {
                const approval = approvals[api.wf_approval(i)], decisionRevision = api.wf_decision_revision(i);
                return Object.freeze({ ...rows[i], status: statuses[api.wf_state(i)],
                    ...(approval && { approval }), ...(decisionRevision && { decisionRevision }),
                    ...(refs[i] !== undefined && { resultRef: refs[i] }) });
            })),
        });
    }
    const initial = prior ?? snapshot();
    if (resume !== undefined && initial.status !== resume.status)
        invalid();
    return { api, statuses, rows, refs, names, initial, snapshot, controlled };
}
//# sourceMappingURL=workflow-plan.mjs.map
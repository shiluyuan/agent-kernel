import { fail, id, textSize, validId } from "./storage/store-values.mjs";
import { decide } from "./rust-policy.mjs";
import { checkResponse } from "./decisions.mjs";
let schema;
const fields = () => (schema ??= decide("workspace", "fields", null));
export function accessPolicy(authorize, visibleSessionIds, routes) {
    async function grants({ ownerId, actorId }) {
        const ids = await visibleSessionIds({ ownerId, actorId });
        if (!Array.isArray(ids))
            fail("DENIED");
        return ids;
    }
    async function permits(s, action, p = s.sessionId ? { sessionId: s.sessionId } : {}) {
        const { visibleSessionIds: visible, ...principal } = s;
        if (visibleSessionIds && s.sessionId && routes[action]?.scope !== "share" &&
            !(visible ?? await grants(s)).includes(s.sessionId))
            return false;
        return (await authorize(principal, action, structuredClone(p))) === true;
    }
    async function guard(s, action, p) {
        if (!(await permits(s, action, p)))
            fail("DENIED");
    }
    return { grants, permits, guard };
}
const record = v => !!v && typeof v === "object" && !Array.isArray(v);
const hasOnly = (v, keys) => record(v) && Object.keys(v).every(k => keys.includes(k));
export function allowed(body, keys, error = "UNSUPPORTED") {
    if (!hasOnly(body, keys))
        fail(error);
}
function check(op, facts) {
    const error = decide("workspace", op, facts);
    if (error)
        fail(error);
}
const optional = v => v === undefined ? undefined : validId(v);
const integer = v => v === undefined || Number.isSafeInteger(v) ? v : null;
// Represent equality locally. Neither names nor user text enter shared memory.
function slots(items, keys) {
    if (items === undefined)
        return;
    if (!Array.isArray(items) || items.length > fields().limit)
        return null;
    const seen = new Map();
    return Array.from(items, item => {
        if (!hasOnly(item, keys))
            return null;
        return keys.filter(k => k !== "selectionId" || Object.hasOwn(item, k)).map(k => {
            if (!validId(item[k]))
                return null;
            if (!seen.has(item[k]))
                seen.set(item[k], seen.size);
            return seen.get(item[k]);
        });
    });
}
export function validateTurn(p) {
    const { turn, modes, features, skills, references } = fields();
    allowed(p, turn);
    const { mode = "send", required, useMemory } = p;
    check("submit", {
        clientRequestId: validId(p.clientRequestId), text: textSize(p.text),
        mode: modes.includes(mode) ? mode : null, resumeRunId: optional(p.resumeRunId),
        modelId: optional(p.modelId), expectedConfigRevision: optional(p.expectedConfigRevision),
        useMemory: useMemory === undefined ? undefined : typeof useMemory === "boolean",
        attached: !!p.references?.length, selected: !!p.skills?.length, revise: p.revise !== undefined,
        required: !!required?.length, pinned: Array.isArray(required) && required.includes("pinnedConfig"),
        supported: required === undefined || (Array.isArray(required) && required.every(f => features.includes(f))),
        skills: slots(p.skills, skills), references: slots(p.references, references),
    });
}
export function validateControl(p, injection = false) {
    const { controls } = fields();
    const type = injection ? "prompt" : p.type;
    if (!injection) {
        if (typeof type !== "string" || !Object.hasOwn(controls, type))
            fail();
        allowed(p, controls[type]);
    }
    check("control", {
        type, runId: validId(p.runId), clientRequestId: validId(p.clientRequestId),
        requestId: validId(p.requestId), optionId: validId(p.optionId), answers: record(p.answers),
        text: textSize(p.text), expectedTurnId: validId(p.expectedTurnId), limit: integer(p.limit),
    });
}
export function validateReorder({ beforeRequestId, afterRequestId, expectedQueueRevision }) {
    check("reorder", { before: optional(beforeRequestId), after: optional(afterRequestId),
        revision: integer(expectedQueueRevision) });
}
export function draft(value) {
    const { draft, defaults } = fields();
    allowed(value, draft);
    const result = { name: id(value.name), useWhen: id(value.useWhen) };
    const lists = draft.slice(2);
    for (const k of lists)
        result[k] = value[k] ?? (defaults.includes(k) ? [] : null);
    check("draft", Object.fromEntries(lists.map(k => [k, Array.isArray(result[k]) ? result[k].length : null])));
    for (const k of lists)
        result[k] = result[k].map(v => id(v));
    return result;
}
export function validateDecision(input, requests) {
    if (!["approve", "answer"].includes(input.type))
        return;
    const offer = requests.find((x) => x.runId === input.runId && x.data.requestId === input.requestId);
    checkResponse(input, offer);
}
// Stop consuming the request immediately when it crosses the route budget.
export async function boundedBody(stream, maxBytes) {
    const parts = [];
    let bytes = 0;
    for await (const part of stream) {
        if ((bytes += part.length) > maxBytes)
            return null;
        parts.push(part);
    }
    return Buffer.concat(parts);
}
//# sourceMappingURL=workspace-validation.mjs.map
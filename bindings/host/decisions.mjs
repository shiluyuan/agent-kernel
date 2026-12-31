import { isDeepStrictEqual } from "node:util";
import { questionKinds } from "./contracts.generated.mjs";
import { decide, policy } from "./rust-policy.mjs";
import { fail } from "./storage/store-values.mjs";
// Keep custom event names and request bodies outside the decision boundary.
let kinds;
export function offerAction(type) {
    kinds ??= decide("ledger", "offers", null);
    if (kinds.withdraw.includes(type))
        return "withdraw";
    if (kinds.publish.includes(type))
        return "publish";
}
// Only published, committed choices confer authority to respond. Native
// resolution/expiry revokes access even if that notification was filtered.
export function recordDecision(t, fact, frames) {
    const action = offerAction(fact.type);
    if (action === "withdraw")
        t.offers.delete(fact.data.requestId);
    if (action !== "publish")
        return;
    const offer = frames.find((e) => e.type === fact.type && e.data.requestId === fact.data.requestId);
    if (offer)
        t.offers.set(fact.data.requestId, structuredClone(offer));
}
export function checkAnswers(questions, answers) {
    if (!Array.isArray(questions) ||
        !answers ||
        Array.isArray(answers) ||
        typeof answers !== "object")
        fail("INVALID");
    const ids = new Set(questions.map((q) => q.id));
    if (Object.keys(answers).some((key) => !ids.has(key)))
        fail("DENIED");
    for (const q of questions) {
        if (q.required !== undefined && typeof q.required !== "boolean")
            fail("INVALID");
        const present = Object.hasOwn(answers, q.id);
        const value = present ? answers[q.id] : undefined;
        const single = typeof value === "string" && value.isWellFormed();
        const multiple = Array.isArray(value);
        const choices = multiple ? Array.from(value) : [value];
        // Rust str::trim follows Unicode White_Space (unlike JS String.trim).
        const result = policy().answer_check(questionKinds.indexOf(q.kind), q.required === true, !present ? 0 : single ? 1 : multiple ? 2 : 3, single ? /\P{White_Space}/u.test(value) : choices.length > 0, new Set(choices).size === choices.length, choices.every((v) => typeof v === "string" && q.options?.some((o) => o.id === v)));
        if (result === 1)
            fail("DENIED");
        if (result !== 2)
            fail("INVALID");
    }
}
// The same authorization gate runs at queue admission and again immediately
// before dispatch. Only a committed, still-open offer can authorize a choice.
export function checkResponse(input, offer, task, cached) {
    const { requestId, optionId, answers, clientRequestId, type } = input;
    const action = decide("workspace", "response", {
        queued: !task,
        active: !task || !!(task.started && !task.stopping && !task.settled),
        identified: !!(clientRequestId && requestId),
        option: task ? optionId !== undefined : type === "approve",
        answers: task ? answers !== undefined : type === "answer",
        replay: cached ? isDeepStrictEqual(cached.body, { requestId, optionId, answers }) : null,
        count: task?.controls.size ?? 0,
        busy: !!offer?.busy,
        offer: offer && offerAction(offer.type) === "publish" ? offer.type : null,
        offered: !!offer?.data.options?.some(o => o.id === optionId),
    });
    if (action === "answer")
        checkAnswers(offer.data.questions, answers);
    else if (action !== "approve" && action !== "replay")
        fail(action);
    return action;
}
export async function resolveDecision(t, input) {
    const { requestId, optionId, answers, clientRequestId } = input;
    const cached = t.controls.get(clientRequestId), offer = t.offers.get(requestId);
    const action = checkResponse(input, offer, t, cached);
    if (action === "replay")
        return cached.pending;
    const body = structuredClone({ requestId, optionId, answers });
    offer.busy = true;
    // Register before calling a reentrant provider. An unconfirmed receipt
    // remains pinned to its original request even if the call throws.
    const { promise, resolve, reject } = Promise.withResolvers();
    t.controls.set(clientRequestId, { body, pending: promise });
    try {
        resolve(action === "approve"
            ? t.client.resolveApproval(requestId, optionId, clientRequestId)
            : t.client.answer(requestId, answers, clientRequestId));
    }
    catch (error) {
        reject(error);
    }
    return promise;
}
// Keep vendor diagnostics and message contents out of shared Wasm memory.
let observer;
const rules = () => (observer ??= decide("ledger", "observer", null));
export const statusTag = value => rules().statuses.includes(value) ? value : null;
export function observe({ type, data = {} }, failure, seen = false) {
    const { events, outcomes, incomplete } = rules();
    return decide("ledger", "observe", {
        kind: events.includes(type) ? type : null,
        assistant: data.role === "assistant", commentary: data.phase === "commentary",
        final: data.phase == null || data.phase === "final_answer",
        text: typeof data.text === "string" ? !!data.text.trim() : null,
        code: incomplete.includes(data.code) ? data.code : null,
        outcome: outcomes.includes(data.outcome) ? data.outcome : null,
        confirmed: data.cleanup === "confirmed", failure, seen,
    });
}
//# sourceMappingURL=decisions.mjs.map
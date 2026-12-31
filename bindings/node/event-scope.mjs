import { events, sourceError, toolStatuses } from "./protocol.generated.mjs";
export function validateSource(event, binding) {
    switch (sourceError(event, binding)) {
        case "version":
            throw Error("Unsupported runtime event version");
        case "scope":
            throw Error("Unexpected runtime event scope");
        case "sequence":
            throw Error("Invalid runtime sequence");
        default:
            return BigInt(event.runtimeSequence);
    }
}
export function bindSource(current, { sessionId, runId, executionId, epoch }) {
    if ([sessionId, runId, executionId, epoch].some((v) => typeof v !== "string" || !v.trim()))
        throw Error("Invalid execution identity");
    if (current &&
        (current.sessionId !== sessionId ||
            current.runId !== runId ||
            current.executionId !== executionId ||
            current.epoch !== epoch))
        throw Error("Worker is already bound");
    return { sessionId, runId, executionId, epoch };
}
// Never serialize an untrusted event, its data, or arbitrary getters. The
// generated contract checks scope/version; Rust tracks admission and replay.
export function eventFacts(event) {
    return {
        sequence: event.runtimeSequence,
        run: event.scope === "run",
        type: events.includes(event.type) ? event.type : null,
    };
}
export function dataString(value, limit = 512) {
    return typeof value === "string" && value.length <= limit && value.isWellFormed() ? value : false;
}
export function toolFacts(event) {
    const data = event.data ?? {};
    const status = Object.getOwnPropertyDescriptor(data, "status")?.value;
    return {
        callId: dataString(Object.getOwnPropertyDescriptor(data, "callId")?.value),
        status: toolStatuses.includes(status) ? status : null,
    };
}
//# sourceMappingURL=event-scope.mjs.map
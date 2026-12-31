import { bindSource, eventFacts, toolFacts, validateSource } from "./event-scope.mjs";
import { publicFragment } from "./public-summary.mjs";
import { createDecider } from "./rust-policy.mjs";
import { events } from "./protocol.generated.mjs";
export const runtimeEventTypes = events;
export function runtimeEventFilter(selected) {
    if (!Array.isArray(selected) || !selected.every((t) => runtimeEventTypes.includes(t)))
        throw new TypeError("Unknown runtime event");
    const enabled = new Set(selected);
    return (event) => enabled.has(event.type);
}
/** Pass the original observation times on replay, or null. Snapshots include
 * identifiers and durations but no message, tool output or summary text. */
export function createProcessRecorder(source, { limit = 1024 } = {}) {
    const binding = bindSource(null, source);
    const decide = createDecider("telemetry");
    if (!Number.isSafeInteger(limit) || !decide("process", { limit }))
        throw new RangeError("Invalid process limit");
    function observe(event, atMs = null) {
        if (event?.executionId !== binding.executionId || event.epoch !== binding.epoch)
            throw new Error("Unexpected execution lease");
        validateSource(event, binding);
        const facts = eventFacts(event);
        const tool = facts.type === "tool.started" || facts.type === "tool.completed";
        const result = decide("observe", {
            ...facts,
            at: atMs === null || Number.isFinite(atMs) ? atMs : false,
            ...(tool ? toolFacts(event) : publicFragment(event)),
        });
        if (result === "time")
            throw new RangeError("Invalid process time");
        if (typeof result !== "boolean")
            throw new Error("Expected contiguous committed runtime events");
        return result;
    }
    return {
        observe,
        snapshot: () => ({
            sessionId: binding.sessionId,
            runId: binding.runId,
            ...decide("snapshot", {}),
        }),
    };
}
//# sourceMappingURL=process-recorder.mjs.map
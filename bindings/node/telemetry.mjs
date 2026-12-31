import { cleanups, closeOutcomes, sourceError, toolStatuses } from "./protocol.generated.mjs";
import { controller, isRecord, wire } from "./runtime-connection.mjs";
import { dataString, eventFacts, toolFacts } from "./event-scope.mjs";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
// Include only Rust-declared fields. Missing counts, malformed values and
// unrecognized rates must remain distinct, even for BigInt and NaN.
function project(value, shape) {
    if (typeof shape === "number")
        return dataString(value, shape);
    if (Array.isArray(shape))
        return shape.includes(value) ? value : null;
    switch (shape) {
        case "integer": return Number.isSafeInteger(value) ? value : null;
        case "present": return value == null ? null : true;
        case "optional": return value == null ? null : dataString(value);
        case "count": return value == null ? null : dataString(value, 64);
        case "outcomes": return typeof value === "string" && Object.hasOwn(closeOutcomes, value) ? value : null;
        case "cleanups": return cleanups.includes(value) ? value : null;
    }
    if (!isRecord(value))
        return null;
    if (shape === "rates") {
        const keys = Object.keys(value);
        if (keys.some(key => !wire().telemetry.rates.includes(key)))
            return { invalid: false };
        return Object.fromEntries(keys.map(key => [key, dataString(value[key], 31)]));
    }
    const result = {};
    for (const [key, field] of Object.entries(shape))
        result[key] = project(value[key], field);
    return result;
}
function facts(event, schema, type) {
    if (event.scope !== "run")
        return;
    const shape = schema.events[type], data = event.data;
    if (shape === "tool")
        return toolFacts(event);
    if (shape === "usage")
        return { usage: project(data, schema.usage) };
    if (shape === "message") {
        const { role, text, phase } = data;
        return {
            assistant: role === "assistant", text: typeof text === "string" && text.length > 0,
            nonblank: typeof text === "string" && /\S/.test(text), final: phase == null || phase === "final_answer",
        };
    }
    if (shape)
        return project(data, shape);
}
async function measure(decide, model, fn, signal) {
    const token = decide("begin", { model, at: performance.now() });
    const end = (status) => decide("end", {
        token,
        status: toolStatuses.includes(status) ? status : null,
        at: performance.now(),
    });
    const abort = () => end("unknown");
    if (signal?.aborted)
        abort();
    else
        signal?.addEventListener("abort", abort, { once: true });
    try {
        const result = await fn();
        let status = "succeeded";
        if (!model) {
            status = "unknown";
            try {
                status = Object.getOwnPropertyDescriptor(result, "status")?.value;
            }
            catch {
                /* The caller handles invalid tool results. */
            }
        }
        end(status);
        return result;
    }
    catch (error) {
        end("failed");
        throw error;
    }
    finally {
        signal?.removeEventListener("abort", abort);
    }
}
/** One in-memory projection per execution lease. Storage remains authoritative. */
export function createKernelTelemetry(options = {}) {
    const createdAt = performance.now();
    const { startedAtMs, model, price, sessionBaseline } = options;
    const schema = wire().telemetry;
    const decide = controller("telemetry");
    const validTime = startedAtMs === undefined || (Number.isFinite(startedAtMs) && startedAtMs >= 0);
    const init = validTime ? project({ model, price, sessionBaseline }, schema.init) : {};
    if (price != null && init.price === null)
        init.price = false;
    decide("trace", { ...init, started: validTime ? startedAtMs : false });
    const traceId = randomUUID();
    function observe(event, atMs, origin) {
        if (!event?.data || (atMs != null && (!Number.isFinite(atMs) || atMs < 0)))
            throw new TypeError("Invalid runtime event or time");
        // Validate the generated protocol vocabulary here. Rust pins the lease
        // on admission, including a session event that precedes the first run.
        const invalid = sourceError(event, event);
        if (invalid === "scope")
            throw RangeError(schema.scopeError);
        if (invalid)
            throw new TypeError("Invalid runtime event " + invalid);
        const envelope = eventFacts(event);
        return decide("traceEvent", {
            ...envelope,
            at: atMs,
            origin,
            ...project(event, schema.identity),
            ...facts(event, schema, envelope.type),
        });
    }
    function wrap({ commitEvent, invokeTool }) {
        if (typeof commitEvent !== "function" ||
            (invokeTool != null && typeof invokeTool !== "function"))
            throw new TypeError("Invalid kernel callbacks");
        const hooks = {
            async commitEvent(event, signal) {
                const at = performance.now();
                let result;
                try {
                    result = await commitEvent(event, signal);
                }
                catch (error) {
                    decide("commitFailure", {});
                    throw error;
                }
                // Never fail a durable commit due to telemetry projection errors.
                try {
                    observe(event, at, startedAtMs ?? createdAt);
                }
                catch {
                    decide("incomplete", {});
                }
                return result;
            },
        };
        if (invokeTool)
            hooks.invokeTool = (request, signal) => measure(decide, false, () => invokeTool(request, signal), signal);
        return hooks;
    }
    return {
        observe: (event, atMs = null) => observe(event, atMs, startedAtMs),
        wrap,
        measureModel: (fn) => measure(decide, true, fn),
        snapshot: () => ({ traceId, ...decide("snapshot", {}) }),
    };
}
//# sourceMappingURL=telemetry.mjs.map
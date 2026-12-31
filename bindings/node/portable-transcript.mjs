import { historyLimits } from "./protocol.generated.mjs";
import { decide } from "./rust-policy.mjs";
export const portableTranscriptLimits = Object.freeze({
    maxSegments: 4096, maxSegmentBytes: 64 * 1024, maxHistoryBytes: historyLimits.maxBytes,
});
let schema;
function encode(value, name) {
    let text;
    try {
        text = JSON.stringify(value);
    }
    catch {
        throw new TypeError(name + " must be JSON serializable");
    }
    if (text === undefined || Buffer.byteLength(text) > portableTranscriptLimits.maxSegmentBytes)
        throw new TypeError(name + " is too large or not JSON serializable");
    return text;
}
// Render the Rust plan locally. Tool payloads remain inert historical text,
// never tool dispatches or inputs to the Wasm decision boundary.
export function portableTranscriptToHistory(transcript) {
    const { maxSegments, maxHistoryBytes } = portableTranscriptLimits;
    if (!Array.isArray(transcript) || transcript.length > maxSegments)
        throw new TypeError(`transcript must contain at most ${maxSegments} segments`);
    schema ??= decide("transcript", "schema", null);
    const values = [];
    let bytes = 2;
    // Freeze the input extent before any value can invoke toJSON.
    const rows = Array.from({ length: transcript.length }, (_, i) => {
        const segment = transcript[i];
        if (!segment || typeof segment !== "object" || Array.isArray(segment))
            throw new TypeError("transcript segment must be an object");
        const { kind } = segment;
        if (typeof kind !== "string" || !Object.hasOwn(schema, kind))
            throw new TypeError("unsupported transcript segment kind: " + kind);
        const row = {}, facts = {};
        for (const [key, type] of Object.entries(schema[kind])) {
            let value = segment[key];
            if (type === "json")
                value = encode(value ?? (key === "input" ? {} : null), kind + "." + key);
            if (value === undefined)
                continue;
            row[key] = value;
            facts[key] = typeof value !== "string" ? null : type === "id" && !value.trim() ? 0 : value.length;
            if (typeof value === "string")
                bytes += Buffer.byteLength(value);
        }
        if (bytes > maxHistoryBytes)
            throw new TypeError("portable transcript exceeds 256 KiB");
        values.push(row);
        const role = kind === "message" ? segment.role : null;
        return { kind, facts, role: role === "user" || role === "assistant" ? role : null };
    });
    const plan = decide("transcript", "plan", rows);
    if (plan.error)
        throw new TypeError(plan.error);
    const history = plan.map(({ role, parts, agent }, i) => ({
        role, content: parts.map(([prefix, key]) => prefix + values[i][key]).join(""),
        ...(agent && { agentId: values[i].agentId }),
    }));
    if (Buffer.byteLength(JSON.stringify(history)) > maxHistoryBytes)
        throw new TypeError("portable transcript exceeds 256 KiB");
    return history;
}
//# sourceMappingURL=portable-transcript.mjs.map
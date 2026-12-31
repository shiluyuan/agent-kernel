import { plainRecord, checked } from "./runtime-connection.mjs";
import { policy } from "./rust-policy.mjs";
import { evidence } from "./protocol.generated.mjs";
const { schemaVersion, kinds, codes, maxRequirements } = evidence;
const fields = ["schemaVersion", "id", "kind", "status", "summary", "source", "recordedAtMs", "digest", "details"];
function read(input, name, allowed) {
    if (!plainRecord(input))
        throw new TypeError("Invalid " + (name === "evidenceGate" ? "evidence gate" : name));
    if (!allowed)
        return input;
    const value = {};
    for (const key of Reflect.ownKeys(input)) {
        if (!allowed.includes(key))
            throw new TypeError(`Unknown ${name}.${String(key)}`);
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (!Object.hasOwn(descriptor, "value"))
            throw new TypeError(`Invalid ${name}.${key}`);
        value[key] = descriptor.value;
    }
    return value;
}
// The gate sees lengths and character classes, never the text or details.
const text = s => typeof s === "string" && s.isWellFormed()
    ? [Buffer.byteLength(s), !/\P{White_Space}/u.test(s), /\p{Cc}/u.test(s)] : null;
export function normalizeEvidence(input) {
    const row = read(input, "evidence", fields);
    checked("evidence", {
        valid: row.schemaVersion === schemaVersion && kinds.includes(row.kind) &&
            typeof row.status === "string" && Object.hasOwn(codes, row.status),
        at: Number.isSafeInteger(row.recordedAtMs) && row.recordedAtMs >= 0 ? row.recordedAtMs : null,
        text: [row.id, row.summary, row.source, row.digest].map(text), digest: row.digest !== undefined,
    });
    if (row.details !== undefined) {
        let bytes;
        try {
            bytes = Buffer.byteLength(JSON.stringify(row.details));
        }
        catch {
            throw TypeError("Invalid evidence.details");
        }
        if (!policy().evidence_record(BigInt(row.recordedAtMs), bytes))
            throw TypeError("evidence.details exceeds 64 KiB");
    }
    return Object.freeze(Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]])));
}
export function normalizeEvidenceGate(input) {
    const gate = read(input, "evidenceGate", ["schemaVersion", "id", "requiredEvidence"]);
    const values = gate.requiredEvidence;
    const ids = Array.isArray(values) && values.length <= maxRequirements ? Array.from(values) : [];
    checked("gate", [gate.schemaVersion === schemaVersion, ids.map(text), new Set(ids).size, text(gate.id)]);
    return Object.freeze({ schemaVersion, id: gate.id, requiredEvidence: Object.freeze(ids) });
}
export function evaluateEvidenceGate(gateInput, recordsInput) {
    const gate = normalizeEvidenceGate(gateInput);
    const statuses = new Map();
    const entries = recordsInput instanceof Map
        ? [...recordsInput.entries()] : Object.entries(read(recordsInput, "evidence records"));
    for (const [key, value] of entries) {
        const row = normalizeEvidence(value);
        if (key !== row.id)
            throw new TypeError("Evidence map key does not match evidence.id");
        if (statuses.has(key))
            throw new TypeError("Duplicate evidence id");
        statuses.set(key, codes[row.status]);
    }
    const ids = gate.requiredEvidence;
    const { passed, ...buckets } = checked("assess", ids.map(id => statuses.get(id) ?? 0));
    for (const key of Object.keys(buckets))
        buckets[key] = Object.freeze(buckets[key].map(i => ids[i]));
    return Object.freeze({ gateId: gate.id, passed, ...buckets });
}
export function assertEvidenceGate(gate, records) {
    const result = evaluateEvidenceGate(gate, records);
    if (!result.passed) {
        const error = new Error("Evidence gate is not satisfied");
        error.name = "EvidenceGateError";
        error.result = result;
        throw error;
    }
    return result;
}
export const evidenceSchemaVersion = schemaVersion;
//# sourceMappingURL=evidence-gates.mjs.map
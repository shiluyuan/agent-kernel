// Hash only normalized public snapshots. Preserve v1 JSON key order and array order.
import { createHash } from "node:crypto";
function canonicalize(value) {
    if (Array.isArray(value))
        return value.map(canonicalize);
    if (!value || typeof value !== "object")
        return value;
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalize(value[key])]));
}
export const canonicalJson = (value) => JSON.stringify(canonicalize(value));
export const hashCanonical = (value) => createHash("sha256").update(canonicalJson(value)).digest("hex");
//# sourceMappingURL=canonical-json.mjs.map
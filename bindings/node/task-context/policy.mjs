import { decide } from "../rust-policy.mjs";
import { matchSources } from "./recall.mjs";
// Rank only measurements. Each selected passage is processed separately so
// many authorized documents can exceed the per-call Wasm buffer in aggregate.
export function select(rows, query, maxChars) {
    const groups = matchSources(rows, query);
    const selected = new Array(rows.length);
    for (const required of [true, false]) {
        const batch = decide("recall", "select", [groups[Number(required)], rows.length, required, maxChars]);
        if (batch.error)
            throw new RangeError(batch.error);
        maxChars = batch.remaining;
        for (const [index, reserved, request] of batch.requests) {
            const data = rows[index].data;
            if (request) {
                const part = decide("recall", "expand", [data.text, reserved, maxChars, request]);
                maxChars = part.remaining;
                data.text = part.text ?? data.text;
            }
            selected[index] = data;
        }
    }
    return selected.filter(Boolean);
}
//# sourceMappingURL=policy.mjs.map
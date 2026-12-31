import { decide } from "./rust-policy.mjs";
// Use the same locale-independent NFKC fold as existing host indexes.
// Rust resolves the matching vocabulary for content and hints together.
export function termInput(raw) {
    return { text: raw.normalize("NFKC").toLowerCase() };
}
export function termDecision(op, arg) {
    const result = decide("recall", op, arg);
    if (result?.limit)
        throw new RangeError(result.limit);
    return result;
}
export function recallTerms(raw) {
    return new Map(termDecision("terms", termInput(raw)));
}
//# sourceMappingURL=recall-terms.mjs.map
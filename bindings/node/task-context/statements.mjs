import { decide } from "../rust-policy.mjs";
export function digestDecision(op, arg) {
    const result = decide("recall", op, arg);
    if (result.limit)
        throw new RangeError(result.limit);
    return result;
}
// NFKC can change punctuation and length. Split first, counting only eligible
// sentences across the whole authorized batch before sending the digest.
export function normalizedDocuments(input) {
    let used = 0;
    return input.map(({ text }) => {
        const spans = digestDecision("statements", { text, documents: input.length, used });
        used += spans.length;
        const normal = spans.map((span) => span && text.slice(...span).normalize("NFKC").trim().replace(/\s+/gu, " ").toLowerCase());
        return { text, normal };
    });
}
//# sourceMappingURL=statements.mjs.map
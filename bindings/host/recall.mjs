import { decide, memoryPolicy } from "./rust-policy.mjs";
import { recallTerms, termDecision, termInput } from "./recall-terms.mjs";
export { recallTerms };
export const reviewPreferences = (text) => decide("recall", "review", { text });
export const skipSavedMemories = (query) => decide("recall", "skip", { text: query.normalize("NFKC") });
const maxHints = 16_384;
function hintInputs(hints) {
    const inputs = [];
    for (const hint of hints ?? []) {
        if (inputs.length === maxHints)
            throw new RangeError(`Recall exceeds ${maxHints} hints per memory`);
        inputs.push(termInput(hint));
    }
    return inputs;
}
function evaluate(q, review, memory, { now, similarity: embedding }) {
    if (memory.enabled === false ||
        (memory.expiresAt != null &&
            !(Date.parse(memory.expiresAt) > (now ?? Date.now()))))
        return;
    const learned = memory.learning;
    const semantic = embedding?.(memory) ?? 0;
    if (!Number.isFinite(semantic) || semantic < 0 || semantic > 1)
        throw RangeError("Invalid similarity");
    return termDecision("score", {
        query: q,
        content: termInput(memory.content),
        hints: hintInputs(learned?.hints),
        embedding: semantic,
        unpinned: Boolean(learned && !learned.always),
        tentative: memory.confidence === "tentative",
        review,
    }) ?? undefined;
}
// Keep locale and identity handling local. Rust receives only numeric scores
// in deterministic tie order. Copy the returned indices before any callbacks.
function ranked(rows, limit) {
    if (!limit || !rows.length)
        return [];
    rows.sort((a, b) => b.memory.createdAt.localeCompare(a.memory.createdAt) ||
        b.memory.id.localeCompare(a.memory.id));
    const api = memoryPolicy();
    const input = api.recall_scores(rows.length);
    const scores = new Float64Array(api.memory.buffer, input, rows.length);
    for (let i = 0; i < rows.length; i++)
        scores[i] = rows[i].score;
    const output = api.recall_rank(Math.min(rows.length, limit));
    const order = new Uint32Array(api.memory.buffer, output, api.recall_count());
    return Array.from(order, (i) => rows[i]);
}
// Never return the matched term, raw question, embedding or example text.
export function explainRecall(query, memory, options = {}) {
    return evaluate([...recallTerms(query)], reviewPreferences(query), memory, options);
}
export function recallRanker(query, limit, options = {}) {
    if (!Number.isSafeInteger(limit) || limit < 0)
        throw new RangeError("Invalid recall limit");
    const q = [...recallTerms(query)];
    const review = reviewPreferences(query);
    let best = [];
    return {
        add(page) {
            // Keep the last complete ranking if any record in this page fails.
            const next = best.slice();
            for (const memory of page) {
                const match = evaluate(q, review, memory, options);
                if (match)
                    next.push({ memory, ...match });
            }
            best = ranked(next, limit);
        },
        finish() {
            return {
                memories: best.map((row) => row.memory).reverse(),
                relevance: new Map(best.map(({ memory, score }) => [memory.id, score])),
            };
        },
    };
}
export function isMemoryCandidate(content, correction = false) {
    if (!memoryPolicy().recall_length(content.length))
        return false;
    return decide("recall", "candidate", {
        text: content,
        normal: content.normalize("NFKC"),
        correction: Boolean(correction),
    });
}
//# sourceMappingURL=recall.mjs.map
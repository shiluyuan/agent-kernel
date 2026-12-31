import { decide } from "../rust-policy.mjs";
import { idSet, normalize } from "./recall.mjs";
import { digestDecision, normalizedDocuments } from "./statements.mjs";
export function isContextCorrection(text) {
    return decide("recall", "correction", { text });
}
// Keep source IDs and host metadata local. A replacement shadows a previous
// revision even if it is no longer an authorized user record.
function resolve(mode, { sources, maxItems = 24, previous, authorizedIds }) {
    if (!Number.isSafeInteger(maxItems) || maxItems < 0)
        throw new RangeError("Invalid maxItems");
    const allowed = authorizedIds === undefined ? null : idSet(authorizedIds);
    if (previous !== undefined && !allowed)
        throw new TypeError("Reauthorize previous context IDs");
    const replaced = new Set();
    const rows = normalize(sources, replaced);
    const input = [
        ...normalize(previous ?? []).filter(({ data }) => !replaced.has(data.id)),
        ...rows,
    ].map(({ data }) => data).filter(({ kind, id }) => kind === "user" && (!allowed || allowed.has(id)));
    const result = digestDecision(mode, {
        documents: normalizedDocuments(input),
        max: maxItems,
    });
    if (mode === "changes")
        return result.map(({ index, ...op }) => ({ id: input[index].id, ...op }));
    const highlights = result.entries.map(([i, text, category]) => ({
        ...input[i], text, category,
    }));
    const edits = result.edits
        .filter(([i]) => replaced.has(input[i].id))
        .map(([i, text]) => ({ id: input[i].id, text }));
    return { highlights, edits };
}
export function extractContextHighlights(options) {
    return resolve("last", options).highlights;
}
export function summarizeUserContext(options) {
    return resolve("digest", options);
}
export function userContextChanges({ sources, authorizedIds }) {
    return resolve("changes", { sources, authorizedIds });
}
//# sourceMappingURL=digest.mjs.map
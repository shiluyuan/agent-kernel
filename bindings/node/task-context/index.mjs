import { select } from "./policy.mjs";
import { idSet, normalize } from "./recall.mjs";
function result(sources, omitted) {
    return {
        text: sources.length ? JSON.stringify(sources) : "",
        sources,
        omitted,
    };
}
export function buildTaskContext({ sources, query, maxChars, includeIds, excludeIds = [] }) {
    if (!Number.isSafeInteger(maxChars) || maxChars < 0)
        throw new RangeError("Invalid maxChars");
    const known = new Set();
    const eligible = normalize(sources, known);
    const include = includeIds === undefined ? undefined : idSet(includeIds);
    for (const id of include ?? [])
        if (!known.has(id))
            throw Error("Unknown context source");
    const exclude = idSet(excludeIds);
    const rows = eligible.filter(({ data }) => (!include || include.has(data.id)) && !exclude.has(data.id));
    const excerpts = select(rows, query, maxChars);
    return result(excerpts, rows.length - excerpts.length);
}
export function restrictTaskContext(context, authorizedIds) {
    if (!Number.isSafeInteger(context.omitted) || context.omitted < 0)
        throw new RangeError("Invalid omitted count");
    const allowed = idSet(authorizedIds);
    const selected = [];
    for (const { data } of normalize(context.sources))
        if (allowed.has(data.id))
            selected.push(data);
    return result(selected, context.omitted);
}
export { extractContextHighlights, isContextCorrection, summarizeUserContext, userContextChanges, } from "./digest.mjs";
//# sourceMappingURL=index.mjs.map
import { decide } from "../rust-policy.mjs";
// No model calls, implicit access to history, or process-wide content cache.
// Kind order is shared with policy::task::Candidate.
const types = [
    "user",
    "assistant",
    "memory",
    "file",
    "summary",
    "decision",
];
function check(value, max = Number.MAX_SAFE_INTEGER) {
    if (typeof value !== "string" ||
        !value.trim() ||
        value.length > max ||
        !value.isWellFormed() ||
        value.includes("\0")) {
        throw new TypeError("Invalid context source text or identity");
    }
    return value;
}
function unique(ids, id) {
    if (ids.has(check(id, 1024)))
        throw TypeError("Duplicate context source ID");
    ids.add(id);
}
export function idSet(values) {
    if (!Array.isArray(values))
        throw TypeError("Expected context source IDs");
    const ids = new Set();
    for (const value of values)
        unique(ids, value);
    return ids;
}
export function normalize(sources, seen = new Set()) {
    if (!Array.isArray(sources))
        throw TypeError("Expected context sources");
    const rows = [];
    for (const source of sources) {
        const { id, kind, label, text, required = false, whole = false, priority = 0 } = source;
        unique(seen, id);
        const code = types.indexOf(kind);
        if (code < 0 ||
            typeof required !== "boolean" ||
            typeof whole !== "boolean" ||
            !Number.isFinite(priority)) {
            throw new TypeError("Invalid context source");
        }
        const data = { id, kind };
        if (label !== undefined)
            data.label = check(label, 1024);
        data.text = check(text);
        // Deliberately don't spread host records into the model payload.
        rows.push({ data, required, whole, priority, kind: code });
    }
    return rows;
}
// East Asian runs are matched verbatim. For the other words pass only
// changed forms, preserving all offsets into the original source.
const words = /[[\p{L}\p{N}]--[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]]+/gv;
// Bound the number of dictionary entries before the Wasm JSON decoder
// allocates a key and value for each changed form.
const maxFolded = 65_536;
function input(text) {
    const folded = Object.create(null);
    let count = 0;
    for (const [raw] of text.matchAll(words)) {
        if (folded[raw] !== undefined)
            continue;
        const normalized = raw.normalize("NFKC").toLowerCase();
        if (raw === normalized)
            continue;
        if (++count > maxFolded)
            throw new RangeError(`Recall exceeds ${maxFolded} unique folded words per text`);
        folded[raw] = normalized;
    }
    return { text, folded };
}
export function matchSources(rows, query) {
    if (typeof query !== "string" || !query.isWellFormed())
        throw new TypeError("Invalid query");
    const terms = decide("recall", "query", input(query));
    const groups = [[], []];
    rows.forEach((row, index) => {
        const { text, label, kind } = row.data;
        const { matches, cue, size, minimum, anchor } = decide("recall", "measure", {
            terms, user: kind === "user", whole: row.whole,
            body: terms.length ? input(text) : { text },
            label: terms.length && label ? input(label) : undefined,
        });
        const overhead = JSON.stringify({ ...row.data, text: "" }).length + 1;
        groups[Number(row.required)].push([index, row.kind, row.priority, matches, cue, overhead, size, minimum, anchor]);
    });
    return groups;
}
//# sourceMappingURL=recall.mjs.map
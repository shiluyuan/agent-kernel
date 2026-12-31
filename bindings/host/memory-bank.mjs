import { memoryPolicy } from "./rust-policy.mjs";
import { recallRanker, skipSavedMemories } from "./recall.mjs";
import { TurnConflict } from "./agent-turns.mjs";
function normalize(v) {
    if (!Array.isArray(v) ||
        !v.length ||
        v.length > 8192 ||
        v.some((x) => !Number.isFinite(x)))
        throw TypeError("Invalid embedding");
    const norm = Math.hypot(...v);
    if (!norm || !Number.isFinite(norm))
        throw TypeError("Invalid norm");
    return v.map((x) => x / norm);
}
function text(s, max) {
    if (typeof s !== "string" ||
        !s.trim() ||
        s.length > max ||
        s.includes("\0") ||
        !s.isWellFormed())
        throw TypeError("Invalid memory");
    return s.trim();
}
// Shared validation and compare-and-replace rules for encrypted checkpoints
// and workspace storage. Providers keep their own commit and locking semantics.
export function evolveMemory(value, input, now) {
    const active = (rows) => (rows ?? []).filter((m) => !m.expiresAt || Date.parse(m.expiresAt) > now());
    const id = text(text(input.key, 96).normalize("NFKC").toLowerCase(), 96);
    const rows = active(value), prior = rows.find((m) => m.id === id);
    const next = rows.filter((m) => m.id !== id);
    if (input.action === "forget") {
        if (!prior)
            throw new TurnConflict("Memory missing");
    }
    else {
        if (!["remember", "correct"].includes(input.action))
            throw TypeError("Unknown memory action");
        if (!!prior !== (input.action === "correct"))
            throw new TurnConflict("Confirm memory replacement");
        const content = text(input.content, 2048);
        const hints = input.hints ?? [];
        if (!Array.isArray(hints) || hints.length > 10)
            throw TypeError("Invalid hints");
        const row = {
            id,
            content,
            learning: { hints: hints.map((h) => text(h, 256)) },
            createdAt: new Date(now()).toISOString(),
            confidence: "confirmed",
        };
        if (input.expiresAt != null) {
            if (!(Date.parse(input.expiresAt) > now()))
                throw TypeError("Invalid expiration");
            row.expiresAt = new Date(input.expiresAt).toISOString();
        }
        next.push(row);
        return { next, prior, row };
    }
    return { next, prior };
}
// The caller supplies a trusted scope (including the memory space, not an arbitrary thread).
export function memoryBank(store, scope, { embedding, now = Date.now } = {}) {
    const s = structuredClone(scope), key = "memories:v1";
    const model = embedding && text(embedding.model, 128);
    const read = () => store.checkpoint(s, key);
    const active = (rows) => (rows ?? []).filter((m) => !m.expiresAt || Date.parse(m.expiresAt) > now());
    const publicRow = ({ model, vector, ...row }) => row;
    function list() {
        const { revision, value } = read();
        return { revision, items: active(value).map(publicRow) };
    }
    async function change(revision, input) {
        const { revision: current, value } = read();
        if (current !== revision)
            throw new TurnConflict("Memory changed");
        const { next, prior, row } = evolveMemory(value, input, now);
        if (row && embedding) {
            row.vector = normalize(await embedding.embed(row.content));
            row.model = model;
        }
        if (row && ((prior && !active([prior]).length) || !active([row]).length))
            throw new TurnConflict("Memory expired during update");
        store.commitCheckpoint(s, key, revision, () => active(next));
        return list();
    }
    async function recall(query, limit = 8) {
        if (!Number.isSafeInteger(limit) || limit < 0)
            throw new RangeError("Invalid recall limit");
        if (!limit || skipSavedMemories(query))
            return [];
        const { revision, value } = read();
        const rows = active(value);
        if (!rows.length)
            return [];
        const q = embedding && normalize(await embedding.embed(text(query, 32000)));
        if (read().revision !== revision)
            throw new TurnConflict("Memory changed during recall");
        const ranker = recallRanker(query, limit, {
            now: now(),
            similarity: (m) => {
                if (!q || m.model !== model || m.vector?.length !== q.length)
                    return 0;
                const cos = m.vector.reduce((sum, v, i) => sum + v * q[i], 0);
                return memoryPolicy().recall_embedding(cos);
            },
        });
        ranker.add(rows);
        const { memories, relevance } = ranker.finish();
        return memories
            .reverse()
            .map((m) => ({ ...publicRow(m), score: relevance.get(m.id) }));
    }
    return { list, change, recall };
}
//# sourceMappingURL=memory-bank.mjs.map
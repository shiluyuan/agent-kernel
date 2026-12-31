import { TurnConflict } from "../agent-turns.mjs";
import { evolveMemory } from "../memory-bank.mjs";
import { loadDeliveries } from "../results-tasks.mjs";
import { actor, fail, id, json, key, number, scope } from "./store-values.mjs";
import { allowed } from "../workspace-validation.mjs";
import { readScope } from "./store-workspace-directory.mjs";
async function cursor(q, s) {
    const row = await q.one("session.cursor", ...scope(s));
    return number(Number(row?.cursor_seq ?? 0));
}
async function memory(q, s, lock, revisionOnly = false) {
    const who = actor(s);
    if (lock)
        await q.run("memory.create", ...who);
    const name = revisionOnly ? (lock ? "memory.fence" : "memory.revision")
        : (lock ? "memory.lock" : "memory.read");
    return q.one(name, ...who);
}
async function snapshot(q, s, lock = false) {
    const row = await memory(q, s, lock);
    const now = await q.now(), items = JSON.parse(row?.items ?? "[]");
    return {
        revision: number(Number(row?.revision ?? 0)),
        now, items: items.filter(m => !m.expiresAt || Date.parse(m.expiresAt) > now),
    };
}
// Called while holding the session lock. Use the same lock order on both DBs.
// Never wait on a summarizer, provider or ACL service inside a transaction.
export async function verifyMemoryFence(q, request) {
    const fence = request.submission?.contextFence;
    if (!fence)
        return;
    await verify(q, request, fence, true);
    if (fence.usesMemory)
        await q.run("memory.link", key(request), id(request.actorId), fence.revision, fence.expiresAt);
}
async function verify(q, s, fence, lock = false) {
    if (!fence || ["ownerId", "actorId", "sessionId"].some(k => s[k] !== fence[k]))
        fail("DENIED");
    if ((await cursor(q, s)) !== number(fence.through))
        fail("CONFLICT");
    if (!fence.usesMemory)
        return;
    const row = await memory(q, s, lock, true);
    if (!row || Number(row.revision) !== number(fence.revision))
        fail("CONFLICT");
    if (fence.expiresAt !== null && number(fence.expiresAt) <= await q.now())
        fail("CONFLICT");
}
async function change(q, s, request) {
    allowed(request, ["revision", "update"], "INVALID_INPUT");
    const { revision, update } = request;
    number(revision);
    const fields = update?.action === "forget" ? ["action", "key"]
        : ["action", "key", "content", "expiresAt", "hints"];
    allowed(update, fields, "INVALID_INPUT");
    if (update.expiresAt !== undefined && typeof update.expiresAt !== "string")
        fail();
    const prev = await snapshot(q, s, true);
    if (prev.revision !== revision)
        fail("CONFLICT");
    let items;
    try {
        items = evolveMemory(prev.items, update, () => prev.now).next;
    }
    catch (error) {
        if (error instanceof TurnConflict)
            fail("CONFLICT");
        if (error instanceof TypeError || error instanceof RangeError)
            fail();
        throw error;
    }
    const encoded = json(items);
    if (items.length > 128 || Buffer.byteLength(encoded) > 512 * 1024)
        fail("TOO_LARGE");
    const saved = await q.one("memory.update", encoded, ...actor(s), revision);
    if (!saved)
        fail("CONFLICT");
    return { revision: number(Number(saved.revision)), items };
}
// Fetch at most one character past the client context limit. Dropping the
// entire pair is safer than quoting an answer without its final qualification.
function fitsMessage(value) {
    return value.trim() && (value.length <= 65536 || [...value].length <= 65536);
}
// Select current, successful attempts authored by this member. A branch may
// inherit only memory-independent answers. Legacy rows with no author stay out.
// After a regeneration, later questions answered from the superseded version
// remain browsable but are not automatically used as context for new answers.
async function history(q, s, { revision = -1, ms = 0, before, limit = 96, opening }) {
    const actorId = id(s.actorId);
    const recent = await q.all(opening ? "memory.context" : "memory.recent", ...scope(s), actorId, number(before), actorId, revision, ms, limit);
    recent.reverse();
    const deliveries = await loadDeliveries(q, s, recent.map(r => r.run_id));
    const rows = recent.filter((r, i) => deliveries[i].state.delivery === "complete" &&
        fitsMessage(r.question) && fitsMessage(r.answer));
    return {
        rows: rows.map(({ run_id, question, answer }) => ({ runId: run_id, question, answer })),
        skipped: Number(recent[0]?.total ?? recent.length) - rows.length,
        inherited: rows.some(row => row.revision !== null),
        expiry: rows.flatMap(row => row.expires_at === null ? [] : [Number(row.expires_at)]),
    };
}
export function createMemoryStore(tx) {
    return {
        list(s) {
            return tx(async (q) => {
                const { revision, items } = await snapshot(q, s);
                return { revision, items };
            }, true);
        },
        change(s, p) {
            const [who, update] = structuredClone([s, p]);
            return tx(q => change(q, who, update));
        },
        check: (s, fence) => tx(q => verify(q, s, fence), true),
        async branchHistory(ref, { before, limit = 96 }) {
            const s = readScope(ref);
            return tx(async (q) => {
                if (!number(limit) || limit > 96)
                    fail();
                return (await history(q, s, { before, limit })).rows;
            }, true);
        },
        async contextRows(ref, { memory, history: readHistory }) {
            const s = readScope(ref);
            return tx(async (q) => {
                const saved = memory
                    ? await snapshot(q, s)
                    : { revision: 0, items: [], now: await q.now() };
                const through = await cursor(q, s);
                const prior = readHistory
                    ? await history(q, s, {
                        before: Number.MAX_SAFE_INTEGER, opening: true,
                        revision: memory ? saved.revision : -1, ms: saved.now,
                    })
                    : { rows: [], skipped: 0, inherited: false, expiry: [] };
                return { ...prior, ...saved, through };
            }, true);
        },
    };
}
//# sourceMappingURL=store-memories.mjs.map
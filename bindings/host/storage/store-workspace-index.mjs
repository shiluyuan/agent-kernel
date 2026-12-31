import { randomUUID } from "node:crypto";
import { decide } from "../rust-policy.mjs";
import { offerAction } from "../decisions.mjs";
// Session lock first, directory clock second. Neither callbacks nor external I/O
// belong here. A raw worker frame or a private request body is never indexed.
import { envelope, id, json, key, number } from "./store-values.mjs";
// A revision is allocated under a database row lock, so commits cannot become
// visible in reverse order. Actor-only edits are filtered on read.
export async function tick(q, owner) {
    const row = await q.one("activity.tick", owner);
    return number(Number(row.revision));
}
const clean = (s) => s.toWellFormed().replaceAll("\0", "�");
function blank() {
    return { activity_at: 0, through_seq: 0, attention: 0, pending: [], changed: 0 };
}
// Only fields from turn.original may be inherited across retries.
function initial(run, start, original) {
    return {
        ...run, first_seq: start, last_seq: start - 1, anchor: start, question: "",
        ...original, answer: "", version: null, message_id: null, calls: [],
    };
}
export function eventEnvelope(sessionId, runId, sequence, event) {
    const { type, data, createdAt } = event;
    return envelope(sessionId, runId, sequence, {
        type, data: data ?? {}, createdAt: typeof createdAt === "string" ? createdAt : "",
    });
}
// The transaction supplies only row positions, bounded tags, timestamps
// and local identifiers. Rebuilding uses exactly the same Rust reducer.
let kinds;
async function fold(q, ids, state, turn, entries, retired) {
    kinds ??= new Set(decide("projection", "kinds", null));
    const pending = state.pending, slots = new Map();
    function slot(value) {
        if (typeof value !== "string")
            return null;
        if (!slots.has(value))
            slots.set(value, slots.size);
        return slots.get(value);
    }
    const message = id => typeof id === "string" ? clean(id) : null;
    const change = decide("projection", "fold", {
        question: !turn.question && Number(turn.first_seq) === Number(turn.anchor),
        message: slot(turn.message_id), version: !!turn.version, running: turn.status === "running",
        pending: pending.map(e => slot(e.data.requestId)),
        calls: turn.calls.map(slot), retired: retired ? slot(retired) : null,
        rows: entries.map(e => {
            const d = e.data ?? {}, at = Date.parse(e.createdAt);
            return {
                kind: kinds.has(e.type) || offerAction(e.type) ? e.type : "",
                text: typeof d.text === "string" ? !!d.text : null,
                assistant: d.role === "assistant", user: d.role === "user", commentary: d.phase === "commentary",
                message: slot(message(d.messageId)), tool: slot(d.callId), request: slot(d.requestId),
                at: Number.isFinite(at) ? at : Number(turn.created_at),
            };
        }),
    });
    const offer = i => {
        if (i < pending.length)
            return pending[i];
        const e = entries[i - pending.length];
        return eventEnvelope(ids[1], turn.run_id, e.sequence, e);
    };
    const text = i => clean(entries[i].data.text);
    if (entries.length)
        state.through_seq = turn.last_seq = entries.at(-1).sequence;
    if (change.question !== null)
        turn.question = text(change.question);
    if (change.answer.length) {
        const e = entries[change.answer.at(-1)];
        turn.answer = (change.replace ? "" : turn.answer) + change.answer.map(text).join("");
        turn.message_id = message(e.data.messageId);
        turn.version = change.completed ? String(e.sequence) : null;
    }
    if (change.attention !== null) {
        state.activity_at = Math.max(Number(state.activity_at), change.activity);
        state.attention = entries[change.attention].sequence;
    }
    const values = [...slots.keys()];
    turn.calls = change.calls.map(i => values[i]);
    state.pending = change.pending.map(offer);
    const token = turn.lease_key;
    if (change.retired !== null)
        await q.run("offer.retire", token, offer(change.retired).sequence);
    await q.batch("turn.details", change.details, i => [token, entries[i].sequence]);
    return change.changed;
}
async function saveTurn(q, ids, t) {
    await q.run("turn.upsert", ...ids, t.lease_key, t.run_id, t.question_id, t.author_id, t.created_at, t.anchor, t.first_seq, t.last_seq, t.question, t.answer, t.message_id, t.version, t.status, json(t.calls), t.calls.length);
}
async function saveActivity(q, ids, state, changed) {
    if (!changed && Number(state.changed) > 0) {
        await q.run("activity.advance", state.through_seq, ...ids);
        return;
    }
    state.changed = await tick(q, ids[0]);
    await q.run("activity.upsert", ...ids, state.activity_at, state.through_seq, state.attention, json(state.pending), state.changed, randomUUID());
}
export async function projectWorkspace(q, row, lease, payloads, { request, status, retired }) {
    const ids = [row.owner_id, row.session_id], token = key(lease);
    const cursor = Number(row.cursor_seq), start = cursor + 1;
    let state = await q.one("activity.read", ...ids);
    if (Number(state?.through_seq ?? 0) !== cursor)
        state = await rebuild(q, row);
    else if (state)
        state.pending = JSON.parse(state.pending);
    else
        state = blank();
    const entries = payloads.map((p, i) => ({ ...JSON.parse(p), sequence: start + i }));
    // Append deltas in place to avoid a PostgreSQL round trip of the entire answer.
    const delta = !request && !status && !retired && entries.length === 1 &&
        entries[0].type === "message.delta" && entries[0].data;
    if (delta?.role === "assistant" && delta.phase !== "commentary" &&
        typeof delta.messageId === "string" && typeof delta.text === "string") {
        const message = clean(delta.messageId), text = clean(delta.text);
        if (await q.one("turn.delta", start, message, text, text, message, token)) {
            state.through_seq = start;
            return saveActivity(q, ids, state, false);
        }
    }
    let turn = request ? null : await q.one("turn.read", token);
    if (turn)
        turn.calls = JSON.parse(turn.calls);
    else {
        const questionId = request?.questionId == null ? lease.runId : id(request.questionId, true);
        const author = request?.actorId == null ? null : id(request.actorId);
        const at = request ? Date.now() : Number(row.touched);
        if (request) {
            await q.run("turn.origin", token, questionId, author, at, start);
            state.activity_at = Math.max(Number(state.activity_at), at);
        }
        const prior = request?.questionId == null ? null : await q.one("turn.original", ...ids, questionId);
        turn = initial({
            lease_key: token, run_id: lease.runId, question_id: questionId,
            author_id: author, created_at: at, status: "running",
        }, start, prior);
    }
    if (status)
        turn.status = status;
    const changed = await fold(q, ids, state, turn, entries, retired);
    if (status)
        await q.run("offer.clear", token);
    await saveTurn(q, ids, turn);
    await saveActivity(q, ids, state, changed || request || status);
}
// Legacy projection records may not have runId. Only infer it when there is
// exactly one possible run or a recorded begin boundary. Never infer a retry.
export async function rebuild(q, row) {
    const ids = [row.owner_id, row.session_id], cursor = Number(row.cursor_seq);
    const runs = await q.all("turn.runs", ...ids);
    const lookup = new Map(runs.map((r) => [r.run_id, r]));
    const boundaries = new Map(runs.filter((r) => r.first_seq !== null).map((r) => [Number(r.first_seq), r]));
    await q.run("turn.clearDetails", ...ids);
    await q.run("turn.clear", ...ids);
    const state = blank(), originals = new Map();
    let source, turn;
    const batch = [];
    async function flush() {
        if (batch.length)
            await fold(q, ids, state, turn, batch.splice(0));
    }
    for (let after = 0; after < cursor; after += 500) {
        for (const e of await q.events(ids, after, cursor, 500)) {
            source = boundaries.get(e.sequence) ?? source;
            const run = source ?? lookup.get(e.runId) ?? (runs.length === 1 ? runs[0] : null);
            if (!run)
                continue;
            if (turn?.lease_key !== run.lease_key) {
                if (turn) {
                    await flush();
                    await saveTurn(q, ids, turn);
                    const { anchor, created_at, question, author_id } = turn;
                    originals.set(turn.question_id, { anchor, created_at, question, author_id });
                }
                const question_id = run.question_id ?? run.run_id;
                const created_at = Number(run.created_at ?? (Date.parse(e.createdAt) || 0));
                turn = initial({ ...run, question_id, created_at }, e.sequence, originals.get(question_id));
                state.activity_at = Math.max(state.activity_at, created_at);
            }
            batch.push(e);
        }
        await flush();
    }
    if (turn)
        await saveTurn(q, ids, turn);
    if (state.pending.length) {
        const retired = await q.all("offer.retired", turn.lease_key);
        const expired = new Set(retired.map(r => Number(r.seq)));
        state.pending = state.pending.filter(e => !expired.has(e.sequence));
    }
    state.through_seq = cursor;
    await saveActivity(q, ids, state, true);
    return state;
}
//# sourceMappingURL=store-workspace-index.mjs.map
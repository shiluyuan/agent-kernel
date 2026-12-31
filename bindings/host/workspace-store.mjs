import { digest, fail, id, number, scope as keys } from "./storage/store-values.mjs";
import { createDirectory, decode, encode, limit, readScope, search } from "./store-workspace-directory.mjs";
import { eventEnvelope, rebuild } from "./store-workspace-index.mjs";
export async function readAnswer(q, scope, { runId, messageId, version }) {
    const ids = keys(scope);
    if (typeof version !== "string" || !/^[1-9]\d{0,15}$/.test(version))
        fail("NOT_FOUND");
    const row = await q.required("answer.read", ...ids, id(runId, true), id(messageId, true), version, number(Number(version)));
    const { type, data, runId: source } = JSON.parse(row.payload);
    if ((source != null && source !== runId) || type !== "message.completed" ||
        data?.role !== "assistant" || data.messageId !== messageId || typeof data.text !== "string")
        fail("NOT_FOUND");
    return { sessionId: ids[1], questionId: row.question_id, runId, messageId, version, text: data.text };
}
// The latest attempt occupies the position of the original question. The page
// cursors are scoped to the query and committed sequence, never an OFFSET.
async function windowPage(q, scope, o, body) {
    const ids = keys(scope);
    const state = await q.required("activity.cursor", ...ids);
    const through = Number(state.through_seq), size = limit(o.limit, body ? 10 : 30);
    if ([o.before, o.after, o.questionId].filter((x) => x != null).length > 1)
        fail("BAD_CURSOR");
    const pattern = search(o.query);
    const tag = digest(["turns", ...ids, scope.actorId, through, pattern, body]);
    const jump = o.questionId != null, cursor = o.after ?? o.before;
    const edge = jump ? id(o.questionId, true)
        : cursor == null ? Number.MAX_SAFE_INTEGER : number(decode(tag, cursor)[0]);
    const sql = q.plan("window", { body, size, jump, forward: o.after != null, search: pattern !== "%" });
    const rows = await q(sql, ...ids, ...(pattern === "%" ? [] : [pattern]), edge);
    if (jump && !rows.length)
        fail("NOT_FOUND");
    const token = value => value == null ? null : encode(tag, Number(value));
    return {
        items: rows.map(({ previous, following, ...item }) => item),
        before: token(rows[0]?.previous),
        after: token(rows[0]?.following),
        through,
        ...(body ? { pendingRequests: JSON.parse(state.pending) } : {}),
    };
}
async function details(q, scope, { runId, after = 0, limit: requested }) {
    const ids = keys(scope), size = limit(requested, 100, 500);
    const run = await q.required("details.turn", ...ids, id(runId, true));
    const through = Number(run.last_seq);
    if (number(after) > through || (after && after < Number(run.first_seq)))
        fail("BAD_CURSOR");
    const rows = await q.all("details.read", ...ids, run.lease_key, after, through, size + 1);
    const events = rows.slice(0, size).map(({ seq, payload }) => eventEnvelope(ids[1], runId, Number(seq), JSON.parse(payload)));
    return { events, nextCursor: rows.length > size ? events.at(-1).sequence : null, through };
}
export function createWorkspaceStore(tx) {
    async function repair(scope, force = false) {
        const ids = keys(scope);
        return tx(async (q) => {
            const row = await q.required("session.lock", ...ids);
            const indexed = await q.one("activity.through", ...ids);
            if (force || Number(indexed?.through_seq) !== Number(row.cursor_seq))
                await rebuild(q, row);
            return { through: Number(row.cursor_seq) };
        });
    }
    // Legacy data is rebuilt on first access. Normal reads are repeatable-read
    // snapshots and never touch the event table (except explicit process pages).
    async function read(ref, work) {
        const scope = readScope(ref), { acl } = scope;
        id(scope.actorId);
        const single = scope.sessionId !== undefined;
        const ids = single ? keys(scope) : [id(scope.ownerId)];
        const scoped = (q, op) => q(q.plan(op, { single, restricted: !!acl.length }), ...ids, ...acl);
        for (let attempt = 0; attempt < 3; attempt++) {
            const result = await tx(async (q) => {
                const missing = await scoped(q, "missing");
                return missing.length ? { missing } : { value: await work(q, scope, scoped) };
            }, true);
            if (!result.missing)
                return result.value;
            for (const r of result.missing)
                await repair({ ...scope, sessionId: r.session_id });
        }
        fail("CONFLICT");
    }
    return {
        ...createDirectory(tx, read),
        listQuestions: (s, o = {}) => read(s, (q, scope) => windowPage(q, scope, o, false)),
        readTurnWindow: (s, o = {}) => read(s, (q, scope) => windowPage(q, scope, o, true)),
        readRunDetails: (s, o) => read(s, (q, scope) => details(q, scope, o)),
        pendingRequests: scope => read(scope, async (q, _, scoped) => (await scoped(q, "pending")).flatMap(row => JSON.parse(row.pending))),
        rebuild: (scope) => repair(scope, true),
    };
}
//# sourceMappingURL=workspace-store.mjs.map
import { prepareContext, excerpts, fitTokens } from "./long-context.mjs";
import { randomUUID } from "node:crypto";
import { privateStore } from "./private-store.mjs";
import { recallRanker, skipSavedMemories } from "./recall.mjs";
function fail(code = "INVALID") {
    throw Object.assign(Error(code), { code });
}
function valid(value, max) {
    if (typeof value !== "string" || !value.trim() || value.includes("\0") ||
        !value.isWellFormed() || value.length > max)
        fail();
    return value;
}
const cut = (text, n) => text.slice(0, n).replace(/[\ud800-\udbff]$/u, "");
const now = () => new Date().toISOString();
// One exclusive connection per trusted user / workspace / agent / model.
// Only a new exclusive owner may interrupt a lost run.
export function openSingleAgent({ filename, identity, createSessionContext }) {
    const owner = valid(identity, 1024);
    if (typeof createSessionContext !== "function")
        fail();
    const { db, atomic, commands: q, rules } = privateStore(valid(filename, 4096), "single");
    function create(title = "新会话") {
        const id = randomUUID();
        q.create(id, title);
        return id;
    }
    try {
        atomic(() => {
            const row = q.owner();
            if (row && row.owner !== owner)
                fail("WRONG_OWNER");
            if (!row)
                q.init(owner, create());
            if (q.interrupt().changes)
                q.bump();
        });
    }
    catch (error) {
        db.close();
        throw error;
    }
    function check({ sessionId, revision }, write = true) {
        if (typeof sessionId !== "string" || !Number.isSafeInteger(revision))
            fail("STALE");
        const { error } = q.guard(sessionId, revision, Number(write));
        if (error)
            fail(error);
    }
    function page(scope, before, limit = rules.recent) {
        check(scope, false);
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > rules.pageLimit)
            fail("LIMIT");
        const cursor = before === undefined ? Number.MAX_SAFE_INTEGER : q.cursor(scope.sessionId, valid(before, 64))?.n;
        if (!cursor)
            fail("NOT_FOUND");
        const rows = q.turns(scope.sessionId, cursor, limit + 1);
        const turns = rows.slice(0, limit).reverse();
        return { turns, before: rows.length > limit ? turns[0].id : null };
    }
    function deferUntil(deadline) {
        if (!Number.isSafeInteger(deadline) || deadline < 0)
            fail();
        q.defer(deadline);
    }
    function retryAt() {
        const at = q.deadline()?.deadline;
        return at > Date.now() ? at : null;
    }
    function snapshot() {
        const scope = q.meta();
        return {
            ...scope, sessions: q.sessions(), memories: q.notes(),
            turns: q.turns(scope.sessionId, Number.MAX_SAFE_INTEGER, rules.recent).reverse(),
            retryAt: retryAt(), activeRequest: q.running()?.request ?? null,
        };
    }
    function change(scope, action) {
        return atomic(() => {
            check(scope);
            let current = scope.sessionId;
            switch (action?.type) {
                case "new":
                    current = create();
                    break;
                case "switch":
                    current = valid(action.id, 64);
                    break;
                case "fork": {
                    const anchor = q.anchor(current, valid(action.id, 64));
                    if (!anchor)
                        fail("NOT_FOUND");
                    const before = action.position === "before";
                    if (!before && (action.position !== "after" || anchor.status !== "succeeded"))
                        fail();
                    current = create("分支 · " + cut(anchor.input, 24));
                    q.fork(current, scope.sessionId, anchor.n - Number(before));
                    break;
                }
                case "remember": {
                    const key = valid(action.id, 48).trim();
                    if (!q.remember(key, valid(action.content, 512).trim(), now(), key).changes)
                        fail("LIMIT");
                    break;
                }
                case "forget":
                    if (!q.forget(valid(action.id, 48)).changes)
                        fail("NOT_FOUND");
                    break;
                default:
                    fail();
            }
            if (!q.switch(current, current).changes)
                fail("NOT_FOUND");
            return snapshot();
        });
    }
    function begin(scope, request, input) {
        valid(request, 128);
        valid(input, 4000);
        return atomic(() => {
            const prior = q.request(request);
            if (prior) {
                if (prior.session !== scope.sessionId || prior.input !== input)
                    fail("CONFLICT");
                return { id: prior.id, created: false };
            }
            check(scope);
            if (retryAt())
                fail("COOLDOWN");
            const id = randomUUID();
            q.title(cut(input, 28), scope.sessionId, scope.sessionId);
            q.begin(id, scope.sessionId, request, input, now());
            q.bump();
            return { id, created: true };
        });
    }
    function finish(id, status, answer) {
        if (typeof status !== "string" || !Object.hasOwn(rules.outcomes, status))
            fail();
        const output = rules.outcomes[status] ? valid(answer, 1048576) : null;
        atomic(() => {
            if (!q.finish(status, output, valid(id, 64)).changes)
                fail("STALE");
            q.bump();
        });
    }
    async function prepare(id, spec, { tokenBudget, ...limits } = {}) {
        const { sessionId } = q.meta();
        const turn = q.input(valid(id, 64), sessionId);
        if (!turn || spec.sessionId !== sessionId || spec.runId !== id || spec.input !== turn.input)
            fail("STALE");
        const rank = recallRanker(turn.input, 8);
        if (!skipSavedMemories(turn.input))
            rank.add(q.notes());
        const rows = q.history(sessionId, sessionId, sessionId);
        const skipped = rows.length ? rows[0].total - rows.length : 0;
        const prepared = await prepareContext(createSessionContext, { tenantId: "local", subjectId: "owner", sessionId }, spec, rank.finish().memories, rows.map(row => ({
            id: row.id, user: row.input, assistant: cut(row.answer, 65536),
        })), { maxBytes: 65536, maxMessages: 48, summarize: excerpts, ...limits });
        if (q.running()?.id !== id)
            fail("STALE");
        const result = fitTokens(prepared, tokenBudget, skipped);
        limits.signal?.throwIfAborted();
        if (q.running()?.id !== id)
            fail("STALE");
        return result;
    }
    return { snapshot, page, change, begin, prepare, finish, deferUntil, close: () => db.close() };
}
//# sourceMappingURL=single-agent.mjs.map
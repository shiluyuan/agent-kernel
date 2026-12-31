import { randomUUID } from "node:crypto";
import { digest, fail, id, identity, json, key, scope } from "./storage/store-values.mjs";
import { deliveryPlan, lookupRun, toolPayload } from "./results-data.mjs";
import { settleLocked } from "./store-tools.mjs";
function draft(row) {
    if (!row)
        fail("NOT_FOUND");
    return {
        draftId: row.draft_id,
        authorId: row.author_id,
        reviewerId: row.reviewer_id,
        state: row.state,
        revision: row.revision,
        content: JSON.parse(row.content),
    };
}
const pair = (t) => [key(t.lease), id(t.operationId, true)];
const active = async (q, t) => !!await q.one("audit.active", ...pair(t), t.token, t.requestHash);
// Every write follows the existing Host lock order. No permission, registry,
// model or external reconciliation call runs in an open database transaction.
export function createSupervisorStore(tx, locked) {
    const read = ({ ownerId, sessionId }, runId, visit) => {
        const target = { ownerId, sessionId };
        return tx(async (q) => visit(q, await lookupRun(q, target, runId), target), true);
    };
    return {
        // Recheck the pending claim after callbacks, even without a business key.
        reserveEffect(ref, call, businessKey) {
            const lease = identity(ref);
            return locked(lease, true, async (q) => {
                const op = [key(lease), id(call.operationId, true)];
                if (!await q.one("tool.verify", ...op, digest([call.tool, call.input])))
                    fail("CONFLICT");
                if (businessKey === null)
                    return true;
                const effect = digest([...scope(lease), id(businessKey)]);
                return !!await q.one("effect.reserve", effect, ...op);
            });
        },
        issues(s, runId) {
            return read(s, runId, async (q, run, target) => {
                const lease = identity({ ...target, runId, executionId: run.execution_id, epoch: run.epoch });
                const rows = await q.all("audit.issues", run.lease_key);
                return rows.map(row => ({ lease, ...row }));
            });
        },
        remaining(s, runId) {
            return read(s, runId, async (q, run) => Number((await q.one("audit.count", run.lease_key)).count));
        },
        reserve(ticket, ttl) {
            return locked(ticket.lease, false, async (q) => {
                const token = randomUUID();
                const row = await q.one("audit.reserve", token, ttl, ...pair(ticket), ticket.requestHash);
                return row ? { ...ticket, token } : null;
            });
        },
        current: (t) => tx((q) => active(q, t), true),
        settle(ticket, verified, cooldown = 0) {
            return locked(ticket.lease, false, async (q) => {
                const { lease, operationId, token } = ticket;
                if (!await active(q, ticket))
                    return false;
                if (!verified) {
                    await q.run("audit.defer", cooldown, ...pair(ticket), token);
                    return false;
                }
                const { body, large } = toolPayload(verified, json(verified), true);
                const saved = await settleLocked(q, lease, operationId, verified.status, body, true, large);
                await q.run("audit.remove", ...pair(ticket), token);
                return !!saved;
            });
        },
        recordMetrics(ref, snapshot) {
            const lease = identity(ref);
            return locked(lease, false, async (q, session) => {
                if (typeof snapshot.through !== "string" || !!session.prior !== !!snapshot.outcome)
                    return false;
                return !!await q.one("metrics.write", json(snapshot), key(lease), snapshot.through);
            });
        },
        metrics(s, runId) {
            return read(s, runId, async (q, run) => {
                const row = await q.one("metrics.read", run.lease_key);
                const snapshot = row ? JSON.parse(row.snapshot) : null;
                return {
                    runId, status: run.status, snapshot,
                    final: !!snapshot?.outcome && run.status !== "running",
                };
            });
        },
        source(s, runId) {
            return read(s, runId, async (q, run) => {
                const row = await q.one("draft.turn", run.lease_key);
                if (run.status !== "succeeded" || !row)
                    fail("CONFLICT");
                return { runId, ...row };
            });
        },
        async draft(s, draftId) {
            const args = [...scope(s), id(draftId)];
            return tx(async (q) => draft(await q.one("draft.existing", ...args)), true);
        },
        saveDraft(s, clientRequestId, content) {
            const author = id(s.actorId), body = json(content);
            const args = [...scope(s), digest([author, id(clientRequestId)])];
            const revision = digest([...args, JSON.parse(body)]);
            return tx(async (q) => {
                await q.run("draft.create", ...args, author, revision, body);
                const row = await q.one("draft.existing", ...args);
                if (row.revision !== revision)
                    fail("CONFLICT");
                return draft(row);
            });
        },
        review(s, { draftId, revision, approve }) {
            if (typeof approve !== "boolean")
                fail();
            const args = [...scope(s), id(draftId)], reviewer = s.actorId;
            return tx(async (q) => {
                const row = await q.required("draft.lock", ...args);
                const author = row.author_id === id(reviewer);
                const { write } = deliveryPlan("review", [
                    author, !author && row.revision === id(revision),
                    row.reviewer_id === reviewer, row.state, approve,
                ]);
                return draft(write ? await q.one("draft.review", write, reviewer, ...args) : row);
            });
        },
    };
}
//# sourceMappingURL=supervisor-store.mjs.map
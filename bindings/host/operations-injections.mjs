// SQL chooses and locks the relevant generation. The Rust reducer decides
// which transitions are legal for the stored phase and the observed event.
import { fail, id, json, scope, key } from "./storage/store-values.mjs";
import { decide } from "./rust-policy.mjs";
import { args, read, inboxItem } from "./operations-record.mjs";
// RPC replies, committed facts, adapter receipts and recovery all pass
// through the same transition under the lock that protects the source row.
async function handoff(q, row, event, { matches, state, body, reason, receipt = read(row) } = {}) {
    const plan = decide("inbox", "handoff", {
        event, matches, state, phase: row.state, live: !!row.live,
        uncertain: receipt.state === "unconfirmed",
    });
    if (plan.error)
        fail(plan.error);
    if (plan.state)
        receipt.state = plan.state;
    const deferred = plan.delivery === "deferred";
    if (plan.delivery)
        receipt.delivery = plan.delivery;
    if (plan.delivery === "applied")
        delete receipt.reason;
    else if (deferred)
        receipt.reason = id(reason);
    else if (plan.write && reason && event === "reply")
        receipt.reason = reason;
    if (plan.write) {
        const updated = await q.one("op.handoff", plan.phase, json(receipt), deferred ? json(body) : null, row.owner_id, row.session_id, row.actor_id, row.request_id, row.state);
        if (!updated)
            fail("CONFLICT");
    }
    if (event === "claim")
        return !!plan.claimed;
    if (event === "reply")
        return !!plan.write;
    return receipt;
}
// The session is already locked in finish/recover. Settle the durable inbox
// in the same commit, even if a transport callback is still outstanding.
async function close(q, ...query) {
    for (const row of await q.all(...query))
        await handoff(q, row, "close");
}
export const closeInjections = (q, lease) => close(q, "injection.close", ...scope(lease), lease.runId, key(lease));
export const expireInjections = q => close(q, "injection.expired");
// A committed provider event is authoritative even when it races the RPC
// reply. Direct client calls have no workspace operation to settle.
export async function settlePromptDelivery(q, leaseKey, data) {
    if (!["accepted", "applied", "rejected", "unconfirmed"].includes(data.state))
        return;
    const rows = await q.all("injection.lock", leaseKey, data.clientRequestId);
    if (rows.length === 1)
        await handoff(q, rows[0], "commit", { state: data.state });
}
// One snapshot for the operation, lease and deadline. A concurrent close
// cannot supply a terminal status from a different view of the same run.
export async function operationReceipt(q, s, request, signature) {
    const row = await q.one("op.receipt", ...args(s, request));
    if (!row)
        return null;
    const receipt = read(row, signature);
    if (row.kind === "injection")
        return handoff(q, row, "inspect", { receipt });
    const state = decide("inbox", "receipt", {
        phase: row.state, cancel: row.kind === "cancel", expired: !!row.expired,
        status: row.lease_key ? row.run_status : "running",
    });
    return state ? { ...receipt, state } : receipt;
}
export function createInbox(tx) {
    // Always lock the session before its inbox. The TTL is evaluated after
    // obtaining the lock; a waiting writer cannot resurrect an elapsed request.
    async function get(q, s, request) {
        await q.all("session.active", ...scope(s));
        return q.required("injection.active", ...args(s, request));
    }
    async function dispatch(q, s, op, event, options, token = op.leaseKey) {
        const row = await get(q, s, op.receipt);
        return handoff(q, row, event, {
            ...options, matches: row.lease_key === token && row.signature === op.signature,
        });
    }
    return {
        async promptInjections(s, runId, limit = 32, permits) {
            if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128)
                fail("INVALID_INPUT");
            const rows = await tx(q => q.all("injection.inbox", ...scope(s), id(s.actorId), id(runId), limit), true);
            // Product callbacks must run outside the database transaction.
            const visible = [];
            for (const row of rows) {
                const body = JSON.parse(row.body), item = inboxItem(row, { runId }, body);
                if (!permits || await permits(s, body, row.signature))
                    visible.push(item);
            }
            return visible;
        },
        deferPromptInjection(s, op, body, reason = "VERIFY_RECEIPT", state = "unconfirmed") {
            return tx(q => dispatch(q, s, op, "defer", { state, body, reason }));
        },
        applyPromptInjection(s, request) {
            return tx(async (q) => {
                const runId = id(request.runId);
                const row = await get(q, s, request);
                const receipt = read(row);
                return handoff(q, row, "apply", { receipt, matches: row.run_id === runId && receipt.runId === runId });
            });
        },
        claim: (q, op, lease) => dispatch(q, op.scope, op, "claim", {}, key(lease)),
        settle: (q, op, state, reason) => dispatch(q, op.scope, op, "reply", { state, reason }),
    };
}
//# sourceMappingURL=operations-injections.mjs.map
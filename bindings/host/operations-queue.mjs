// Lock order: session (when admitting), queue clock, operation. A worker
// may spend arbitrary time preparing an item before entering this transaction.
import { fail, id, json, scope } from "./storage/store-values.mjs";
import { decide } from "./rust-policy.mjs";
import { args, find, read, inboxItem } from "./operations-record.mjs";
const queuePlan = (op, facts) => decide("inbox", "queue", { op, facts });
async function lockQueue(q, s) {
    const keys = scope(s);
    // A queued session need not have a sessions row yet. Seed old databases
    // from persisted positions, then serialize writers on this stable row.
    const row = await q.one("queue.lock", ...keys) ?? await q.one("queue.create", ...keys, ...keys);
    const now = await q.now();
    const token = { now, stamp: Number(row.stamp), advance };
    async function advance() {
        token.stamp = Math.max(now, token.stamp + 1);
        await q.run("queue.advance", token.stamp, ...keys);
        return token.stamp;
    }
    if (await q.one("queue.expire", ...keys, now))
        await advance();
    return token;
}
export async function reservePosition(q, s, op) {
    const token = await lockQueue(q, s);
    const old = read(await find(q, s, op.receipt), op.signature);
    const plan = queuePlan("reserve", { existing: !!old, next: op.position === "next" });
    if (plan.existing)
        return { old };
    const stamp = await token.advance();
    const position = plan.first ? await q.one("queue.first", stamp, ...scope(s)) : token;
    return { now: token.now, created: Number(position.stamp) };
}
// Runs inside HostStore.begin or the transaction rejecting a prepared turn.
// An out-of-date worker cannot admit, reject or consume a newly reordered item.
export async function settleQueued(q, s, op, receipt) {
    const token = await lockQueue(q, s);
    const row = await q.one("queue.settle", receipt.state, receipt.runId ?? null, json(receipt), ...args(s, receipt), op.signature, ...scope(s));
    const plan = queuePlan("settle", { updated: !!row });
    if (!plan.advance)
        return false;
    await token.advance();
    return true;
}
export async function expireQueued(q) {
    for (const s of await q.all("queue.sweep"))
        await lockQueue(q, s);
}
export function createQueue(tx) {
    const rowsFor = (q, s) => q.all("queue.actor", ...scope(s), id(s.actorId));
    const snapshot = (stamp, rows) => ({
        revision: Number(stamp ?? 0), items: rows.map((row, position) => inboxItem(row, { position })),
    });
    async function queueSnapshot(s) {
        const value = await tx(async (q) => {
            const { stamp, expired } = await q.one("queue.snapshot", ...scope(s), ...scope(s));
            if (queuePlan("snapshot", { expired: !!expired, stamp, rows: 0 }).refresh)
                return null;
            const rows = await rowsFor(q, s);
            if (queuePlan("snapshot", { expired: false, stamp, rows: rows.length }).refresh)
                return null;
            return snapshot(stamp, rows);
        }, true);
        // Only stale or pre-clock snapshots need a writer.
        return value ?? tx(async (q) => snapshot((await lockQueue(q, s)).stamp, await rowsFor(q, s)));
    }
    return {
        queueSnapshot,
        queued: async (s) => (await queueSnapshot(s)).items,
        queueRevision: async (s) => (await queueSnapshot(s)).revision,
        reorderQueued(s, request) {
            return tx(async (q) => {
                const token = await lockQueue(q, s);
                const ids = scope(s), actor = id(s.actorId);
                const { queueRequestId, beforeRequestId, afterRequestId, expectedQueueRevision } = request;
                const from = id(queueRequestId), anchor = beforeRequestId ?? afterRequestId;
                const target = anchor === undefined ? null : id(anchor);
                const slots = await q.one("queue.positions", from, target, ...ids, actor);
                const move = decide("inbox", "reorder", [
                    expectedQueueRevision === undefined || expectedQueueRevision === token.stamp,
                    Number(slots.n), Number(slots.origin), target && Number(slots.anchor), afterRequestId !== undefined,
                ]);
                if (move?.error)
                    fail(move.error);
                // Repair legacy ties across actors before rotating only this actor's slots.
                if (move && slots.tied) {
                    await q.run("queue.repair", ...ids);
                    token.stamp = Math.max(token.stamp, Number((await q.one("queue.latest", ...ids)).stamp));
                }
                if (move) {
                    await q.run("queue.move", ...ids, actor, move.start, move.pivot, move.end);
                    await token.advance();
                }
                return { state: "accepted", ...snapshot(token.stamp, await rowsFor(q, s)) };
            });
        },
        cancelQueued(s, request) {
            return tx(async (q) => {
                const token = await lockQueue(q, s);
                const row = await find(q, s, { clientRequestId: request.queueRequestId });
                if (!row || row.kind !== "turn")
                    fail("NOT_FOUND");
                const plan = queuePlan("cancel", {
                    queued: row.state === "queued", expired: Number(row.expires) <= token.now,
                });
                if (!plan.allowed)
                    return read(row);
                const receipt = {
                    ...read(row), state: "cancelled", reason: "user_cancelled", queueRevision: await token.advance(),
                };
                await q.run("queue.cancel", json(receipt), ...args(s, receipt));
                return receipt;
            });
        },
    };
}
//# sourceMappingURL=operations-queue.mjs.map
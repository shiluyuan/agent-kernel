// Lock order: session (when admitting), queue clock, operation. A worker
// may spend arbitrary time preparing an item before entering this transaction.
import { fail, id, json, scope } from "./store-values.mjs";
import { decide, policy } from "./rust-policy.mjs";
import { args, find, read, inboxItem } from "./operations-record.mjs";

const accept = 1, cancel = 3;

async function advance(q, s, token) {
  token.stamp = Math.max(token.now, token.stamp + 1);
  await q.run("queue.advance", token.stamp, ...scope(s));
  return token.stamp;
}

async function lockQueue(q, s) {
  const keys = scope(s);
  // A queued session need not have a sessions row yet. Seed old databases
  // from persisted positions, then serialize writers on this stable row.
  let row = await q.one("queue.lock", ...keys);
  if (!row) {
    await q.run("queue.create", ...keys, ...keys);
    row = await q.one("queue.lock", ...keys);
  }
  const token = { now: await q.now(), stamp: Number(row.stamp) };
  const expired = await q.all("queue.expire", ...keys, token.now);
  if (expired.length) await advance(q, s, token);
  return token;
}

export async function reservePosition(q, s, op) {
  const token = await lockQueue(q, s);
  const old = read(await find(q, s, op.receipt), op.signature);
  if (old) return { old };
  let created = await advance(q, s, token);
  if (op.position === "next") {
    const head = await q.one("queue.first", ...scope(s));
    if (head.first != null) created = Number(head.first) - 1;
  }
  return { now: token.now, created };
}

// Runs inside HostStore.begin or the transaction rejecting a prepared turn.
// An out-of-date worker cannot admit, reject or consume a newly reordered item.
export async function settleQueued(q, s, op, receipt) {
  const token = await lockQueue(q, s);
  const head = await q.one("queue.head", ...scope(s));
  const first = head?.actor_id === s.actorId && head.request_id === receipt.clientRequestId;
  if (policy().queue_admit(!!head, Number(head?.expires) <= token.now, first) !== accept ||
      head.signature !== op.signature) return false;
  const row = await q.one("queue.settle", receipt.state, receipt.runId ?? null, json(receipt), ...args(s, receipt), op.signature);
  if (!row) return false;
  await advance(q, s, token);
  return true;
}

export async function expireQueued(q) {
  const sessions = await q.all("queue.sweep");
  for (const row of sessions)
    await lockQueue(q, { ownerId: row.owner_id, sessionId: row.session_id });
}

export function createQueue(tx) {
  const rowsFor = (q, s) => q.all("queue.actor", ...scope(s), id(s.actorId));
  const snapshot = (stamp, rows) => ({
    revision: Number(stamp ?? 0), items: rows.map((row, position) => inboxItem(row, { position })),
  });
  async function queueSnapshot(s) {
    const value = await tx(async (q) => {
      const { stamp, expired } = await q.one("queue.snapshot", ...scope(s), ...scope(s));
      if (expired) return null;
      const rows = await rowsFor(q, s);
      return stamp == null && rows.length ? null : snapshot(stamp, rows);
    }, true);
    // Only stale or pre-clock snapshots need a writer.
    return value ?? tx(async q => snapshot((await lockQueue(q, s)).stamp, await rowsFor(q, s)));
  }
  return {
    queueSnapshot,
    queued: async (s) => (await queueSnapshot(s)).items,
    queueRevision: async (s) => (await queueSnapshot(s)).revision,
    reorderQueued(s, request) {
      return tx(async (q) => {
        const token = await lockQueue(q, s);
        const rows = await rowsFor(q, s);
        const index = (requestId) => rows.findIndex((r) => r.request_id === requestId);
        const from = index(id(request.queueRequestId));
        const anchor = request.beforeRequestId ?? request.afterRequestId;
        const move = decide("inbox", "reorder", [
          request.expectedQueueRevision === undefined || request.expectedQueueRevision === token.stamp,
          rows.length, from, anchor === undefined ? rows.length : index(id(anchor)),
          request.afterRequestId !== undefined,
        ]);
        if (move?.error) fail(move.error);
        if (!move) return { state: "accepted", ...snapshot(token.stamp, rows) };
        // Repair legacy ties across all actors before rotating only this
        // actor's slots. The clock fences any stale admission or drag.
        const ids = scope(s);
        if (rows.some((row, i) => row.created === rows[i-1]?.created)) {
          await q.run("queue.repair", ...ids);
          token.stamp = Math.max(token.stamp, Number((await q.one("queue.latest", ...ids)).stamp));
        }
        await q.run("queue.move", ...ids, s.actorId, move.start, move.pivot, move.end);
        await advance(q, s, token);
        return { state: "accepted", ...snapshot(token.stamp, await rowsFor(q, s)) };
      });
    },
    cancelQueued(s, request) {
      return tx(async (q) => {
        const token = await lockQueue(q, s);
        const row = await find(q, s, { clientRequestId: request.queueRequestId });
        if (!row || row.kind !== "turn") fail("NOT_FOUND");
        if (policy().queue_cancel(row.state === "queued", Number(row.expires) <= token.now) !== cancel)
          return read(row);
        const receipt = {
          ...read(row), state: "cancelled", reason: "user_cancelled",
          queueRevision: await advance(q, s, token),
        };
        await q.run("queue.cancel", json(receipt), ...args(s, receipt));
        return receipt;
      });
    },
  };
}

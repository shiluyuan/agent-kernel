// Lock order: session (when admitting), queue clock, operation. A worker
// may spend arbitrary time preparing an item before entering this transaction.
import { fail, id, json, scope } from "./store-values.mjs";
import { policy } from "./rust-policy.mjs";
import { args, find, read, table, where } from "./operations-record.mjs";

const session = " WHERE owner_id=? AND session_id=?";
const queued = session + " AND state='queued'";
const clock = "ak_host_v1_queue_clock";
const revision = "SELECT stamp FROM " + clock + session;
const accept = 1, cancel = 3;

async function advance(q, s, token) {
  token.stamp = Math.max(token.now, token.stamp + 1);
  await q("UPDATE " + clock + " SET stamp=?" + session, token.stamp, ...scope(s));
  return token.stamp;
}

async function lockQueue(q, s, dbClock, lock) {
  const keys = scope(s);
  // A queued session need not have a sessions row yet. Seed old databases
  // from persisted positions, then serialize writers on this stable row.
  let [row] = await q(revision + lock, ...keys);
  if (!row) {
    await q("INSERT INTO " + clock + "(owner_id,session_id,stamp)" +
      " SELECT ?,?,COALESCE(MAX(created),0) FROM " + table + session +
      " ON CONFLICT DO NOTHING", ...keys, ...keys);
    [row] = await q(revision + lock, ...keys);
  }
  const [time] = await q("SELECT " + dbClock + " AS stamp");
  const token = { now: Number(time.stamp), stamp: Number(row.stamp) };
  const expired = await q("UPDATE " + table +
    " SET state='expired',body=NULL,reserved=NULL" + queued +
    " AND expires<=? RETURNING request_id", ...keys, token.now);
  if (expired.length) await advance(q, s, token);
  return token;
}

// A pre-clock database can contain same-millisecond positions. Restore a
// strict order once, before the first drag, without changing actor order.
async function slots(q, s, rows, token) {
  const positions = rows.map((r) => r.created);
  if (new Set(positions).size === positions.length) return positions;
  const all = await q("SELECT actor_id,request_id,created FROM " + table +
    queued + " ORDER BY created,actor_id,request_id", ...scope(s));
  let stamp = 0;
  let index = 0;
  for (const row of all) {
    stamp = Math.max(Number(row.created), stamp + 1);
    if (row.actor_id === s.actorId) rows[index++].created = stamp;
    if (stamp !== Number(row.created))
      await q("UPDATE " + table + " SET created=?" + where,
        stamp, ...scope(s), row.actor_id, row.request_id);
  }
  token.stamp = Math.max(token.stamp, stamp);
  return rows.map((r) => r.created);
}

export async function reservePosition(q, s, op, dbClock, lock) {
  const token = await lockQueue(q, s, dbClock, lock);
  const old = read(await find(q, s, op.receipt), op.signature);
  if (old) return { old };
  let created = await advance(q, s, token);
  if (op.position === "next") {
    const [head] = await q("SELECT MIN(created) AS first FROM " + table + queued, ...scope(s));
    if (head.first != null) created = Number(head.first) - 1;
  }
  return { now: token.now, created };
}

// Runs inside HostStore.begin or the transaction rejecting a prepared turn.
// An out-of-date worker cannot admit, reject or consume a newly reordered item.
export async function settleQueued(q, s, op, receipt, dbClock, lock) {
  const token = await lockQueue(q, s, dbClock, lock);
  const [head] = await q("SELECT actor_id,request_id,signature,expires FROM " + table +
    queued + " ORDER BY created,actor_id,request_id LIMIT 1", ...scope(s));
  const first = head?.actor_id === s.actorId && head.request_id === receipt.clientRequestId;
  if (policy().queue_admit(!!head, Number(head?.expires) <= token.now, first) !== accept ||
      head.signature !== op.signature) return false;
  const [row] = await q("UPDATE " + table +
    " SET state=?,run_id=?,receipt=?,body=NULL" + where +
    " AND signature=? AND state='queued' AND expires>" + dbClock + " RETURNING request_id",
    receipt.state, receipt.runId ?? null, json(receipt), ...args(s, receipt), op.signature);
  if (!row) return false;
  await advance(q, s, token);
  return true;
}

export async function expireQueued(q, dbClock, lock) {
  const sessions = await q("SELECT DISTINCT owner_id,session_id FROM " + table +
    " WHERE state='queued' AND expires<=" + dbClock + " ORDER BY owner_id,session_id");
  for (const row of sessions)
    await lockQueue(q, { ownerId: row.owner_id, sessionId: row.session_id }, dbClock, lock);
}

function queueRow(row, position) {
  const receipt = read(row);
  const input = row.body && JSON.parse(row.body).input;
  return {
    clientRequestId: receipt.clientRequestId,
    text: typeof input?.text === "string" ? input.text : "",
    createdAt: Number(row.created),
    position,
    receipt,
  };
}

export function createQueue(tx, dbClock, lock) {
  const rowsFor = (q, s) => q("SELECT * FROM " + table + queued +
    " AND actor_id=? ORDER BY created,request_id", ...scope(s), id(s.actorId));
  async function queueSnapshot(s) {
    // The usual read path takes no writer lock. If any actor's item expired,
    // persist the expiry and increment the revision before returning the view.
    const snapshot = await tx(async (q) => {
      const [row] = await q(revision, ...scope(s));
      const [expired] = await q("SELECT 1 FROM " + table + queued +
        " AND expires<=" + dbClock + " LIMIT 1", ...scope(s));
      if (expired) return null;
      const rows = await rowsFor(q, s);
      if (rows.length && !row) return null;
      return { revision: Number(row?.stamp ?? 0), items: rows.map(queueRow) };
    }, true);
    if (snapshot) return snapshot;
    return tx(async (q) => {
      const token = await lockQueue(q, s, dbClock, lock);
      return { revision: token.stamp, items: (await rowsFor(q, s)).map(queueRow) };
    });
  }
  return {
    queueSnapshot,
    queued: async (s) => (await queueSnapshot(s)).items,
    queueRevision: async (s) => (await queueSnapshot(s)).revision,
    reorderQueued(s, request) {
      return tx(async (q) => {
        const token = await lockQueue(q, s, dbClock, lock);
        const rows = await rowsFor(q, s);
        const index = (requestId) => rows.findIndex((r) => r.request_id === requestId);
        const from = index(id(request.queueRequestId));
        const anchor = request.beforeRequestId ?? request.afterRequestId;
        const to = policy().queue_move(
          request.expectedQueueRevision === undefined || request.expectedQueueRevision === token.stamp,
          rows.length, from, anchor === undefined ? rows.length : index(id(anchor)),
          request.afterRequestId !== undefined,
        );
        if (to === -2) fail("CONFLICT");
        if (to < 0) fail("NOT_FOUND");
        if (from !== to) {
          // Reuse this actor's slots, preserving every other actor's position.
          const positions = await slots(q, s, rows, token);
          rows.splice(to, 0, ...rows.splice(from, 1));
          for (let i = Math.min(from, to); i <= Math.max(from, to); i++) {
            const row = rows[i];
            row.created = positions[i];
            await q("UPDATE " + table + " SET created=?" + where + " AND state='queued'",
              row.created, ...args(s, read(row)));
          }
          await advance(q, s, token);
        }
        return { state: "accepted", revision: token.stamp, items: rows.map(queueRow) };
      });
    },
    cancelQueued(s, request) {
      return tx(async (q) => {
        const token = await lockQueue(q, s, dbClock, lock);
        const row = await find(q, s, { clientRequestId: request.queueRequestId });
        if (!row || row.kind !== "turn") fail("NOT_FOUND");
        if (policy().queue_cancel(row.state === "queued", Number(row.expires) <= token.now) !== cancel)
          return read(row);
        const receipt = {
          ...read(row), state: "cancelled", reason: "user_cancelled",
          queueRevision: await advance(q, s, token),
        };
        await q("UPDATE " + table + " SET state='cancelled',receipt=?,body=NULL,reserved=NULL" +
          where + " AND state='queued'", json(receipt), ...args(s, receipt));
        return receipt;
      });
    },
  };
}

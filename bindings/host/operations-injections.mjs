// SQL chooses and locks the relevant generation. The Rust reducer decides
// which transitions are legal for the stored phase and the observed event.
import { fail, id, json, scope, key } from "./store-values.mjs";
import { policy } from "./rust-policy.mjs";
import { args, read, table, where } from "./operations-record.mjs";

const phases = ["submitted", "deferred", "dispatching", "accepted", "applied", "rejected", "unconfirmed", "expired"];
const actions = ["inspect", "claim", "defer", "apply", "pending", "delivered", "rejected", "unconfirmed", "close", "expired"];
const pending = "kind='injection' AND state IN ('submitted','deferred','dispatching','accepted')";
const inbox = "kind='injection' AND state IN ('submitted','deferred')";

// Before generation binding, deferred rows had no lease. Never revive such
// an item when a run id is reused after its original execution terminated.
const live = (clock) => `expires>${clock} AND (
  (lease_key IS NOT NULL AND EXISTS (SELECT 1 FROM ak_host_v1_runs r
    WHERE r.lease_key=${table}.lease_key AND r.status='running'))
  OR (lease_key IS NULL AND NOT EXISTS (SELECT 1 FROM ak_host_v1_runs r
    WHERE r.owner_id=${table}.owner_id AND r.session_id=${table}.session_id
      AND r.run_id=${table}.run_id AND r.status<>'running')))`;

function transition(row, action, isLive = true) {
  const uncertain = read(row).state === "unconfirmed";
  const phase = row.state === "submitted" && uncertain ? "deferred" : row.state;
  const next = phases[policy().queue_injection(
    phases.indexOf(phase), actions.indexOf(action), !!isLive, uncertain,
  )];
  if (!next) fail("CONFLICT");
  return next;
}

function result(row, state, reason) {
  const receipt = { ...read(row), state };
  if (state === "applied") {
    receipt.delivery = "applied";
    delete receipt.reason;
  } else if (reason) receipt.reason = reason;
  return receipt;
}

async function save(q, row, phase, receipt, body = null) {
  const [updated] = await q("UPDATE " + table +
    " SET state=?,receipt=?,body=?" + where + " AND state=? RETURNING request_id",
    phase, json(receipt), body, row.owner_id, row.session_id, row.actor_id, row.request_id, row.state);
  if (!updated) fail("CONFLICT");
  return receipt;
}

async function close(q, rows) {
  for (const row of rows) {
    const next = transition(row, "close", false);
    await save(q, row, next, result(row, next));
  }
}

// The session is already locked in finish/recover. Settle the durable inbox
// in the same commit, even if a transport callback is still outstanding.
export async function closeInjections(q, lease, lock) {
  const rows = await q("SELECT * FROM " + table + " WHERE owner_id=? AND session_id=? AND run_id=?" +
    " AND (lease_key=? OR lease_key IS NULL) AND " + pending + " ORDER BY actor_id,request_id" + lock,
    ...scope(lease), lease.runId, key(lease));
  await close(q, rows);
}

export async function expireInjections(q, clock, lock) {
  const rows = await q("SELECT * FROM " + table + " WHERE " + pending +
    " AND NOT (" + live(clock) + ") ORDER BY owner_id,session_id,actor_id,request_id" + lock);
  await close(q, rows);
}

// A committed provider event is authoritative even when it races the RPC
// reply. Direct client calls have no workspace operation to settle.
export async function settlePromptDelivery(q, leaseKey, data, lock) {
  const action = ["accepted", "applied"].includes(data.state) ? "delivered" : data.state;
  if (!["delivered", "rejected", "unconfirmed"].includes(action)) return;
  const rows = await q("SELECT * FROM " + table +
    " WHERE lease_key=? AND request_id=? AND kind='injection'" + lock, leaseKey, data.clientRequestId);
  if (rows.length !== 1) return;
  const [row] = rows;
  const next = transition(row, action);
  if (next !== row.state) await save(q, row, next, result(row, next));
}

export async function injectionReceipt(q, row, clock) {
  const receipt = read(row);
  if (!["submitted", "deferred", "dispatching", "accepted"].includes(row.state)) return receipt;
  const [active] = await q("SELECT 1 FROM " + table + " WHERE owner_id=? AND session_id=?" +
    " AND actor_id=? AND request_id=? AND " + live(clock),
    row.owner_id, row.session_id, row.actor_id, row.request_id);
  const state = transition(row, "inspect", !!active);
  return state === row.state || state === "deferred" ? receipt : result(row, state);
}

export function createInbox(tx, clock, lock) {
  // Always lock the session before its inbox. The TTL is evaluated after
  // obtaining the lock; a waiting writer cannot resurrect an elapsed request.
  async function get(q, s, request) {
    await q("SELECT active_lease FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?" +
      lock, ...scope(s));
    const [row] = await q("SELECT *,(" + live(clock) + ") AS live FROM " + table + where +
      " AND kind='injection'" + lock, ...args(s, request));
    if (!row) fail("NOT_FOUND");
    return row;
  }

  return {
    promptInjections(s, runId, limit = 32) {
      return tx(async (q) => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) fail("INVALID_INPUT");
        const expected = id(runId);
        const rows = await q("SELECT * FROM " + table +
          " WHERE owner_id=? AND session_id=? AND actor_id=? AND run_id=? AND " +
          inbox + " AND " + live(clock) + " ORDER BY created,request_id LIMIT ?",
          ...scope(s), id(s.actorId), expected, limit);
        return rows.map((row) => {
          const receipt = read(row);
          const body = row.body && JSON.parse(row.body);
          if (body?.runId !== expected || receipt.runId !== expected) fail("CONFLICT");
          return {
            clientRequestId: receipt.clientRequestId,
            runId: expected,
            text: typeof body.text === "string" ? body.text : "",
            createdAt: Number(row.created),
            receipt,
          };
        });
      }, true);
    },
    deferPromptInjection(s, op, body, reason = "VERIFY_RECEIPT", state = "unconfirmed") {
      return tx(async (q) => {
        const row = await get(q, s, op.receipt);
        if (row.lease_key !== op.leaseKey || row.state !== "dispatching") return read(row);
        const next = transition(row, "defer", row.live);
        if (next !== "deferred") return save(q, row, next, result(row, next));
        const receipt = {
          ...read(row),
          state: state === "submitted" ? "submitted" : "unconfirmed",
          delivery: "deferred", reason: id(reason),
        };
        return save(q, row, next, receipt, json(body));
      });
    },
    applyPromptInjection(s, request) {
      return tx(async (q) => {
        const runId = id(request.runId);
        const row = await get(q, s, request);
        if (row.run_id !== runId || read(row).runId !== runId) fail("STALE_LEASE");
        if (row.state === "applied") return read(row);
        const next = transition(row, "apply", row.live);
        if (next !== "applied") fail("CONFLICT");
        return save(q, row, next, result(row, next));
      });
    },
    async claim(q, op, lease) {
      const row = await get(q, op.scope, op.receipt);
      if (row.lease_key !== key(lease) || row.state !== "submitted" ||
          row.signature !== op.signature) return false;
      const next = transition(row, "claim", row.live);
      await save(q, row, next, result(row, next));
      return next === "dispatching";
    },
    async settle(q, op, state, reason) {
      const row = await get(q, op.scope, op.receipt);
      if (row.lease_key !== op.leaseKey || row.state !== "dispatching" ||
          row.signature !== op.signature) return false;
      const action = state === "accepted" ? "pending" : state === "applied" ? "delivered" : state;
      const next = transition(row, action, row.live);
      await save(q, row, next, result(row, next, reason));
      return true;
    },
  };
}

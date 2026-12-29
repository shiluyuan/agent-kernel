// SQL chooses and locks the relevant generation. The Rust reducer decides
// which transitions are legal for the stored phase and the observed event.
import { fail, id, json, scope, key } from "./store-values.mjs";
import { decide } from "./rust-policy.mjs";
import { args, read, inboxItem } from "./operations-record.mjs";

// RPC replies, committed facts, adapter receipts and recovery all pass
// through the same transition under the lock that protects the source row.
async function handoff(q, row, event, { matches, state, body, reason, receipt = read(row) } = {}) {
  const plan = decide("inbox", "handoff", {
    event, matches, state, phase: row.state, live: event === "commit" || !!row.live,
    uncertain: receipt.state === "unconfirmed",
  });
  if (plan.error) fail(plan.error);
  if (plan.state) receipt.state = plan.state;
  if (plan.applied) {
    receipt.delivery = "applied";
    delete receipt.reason;
  } else if (plan.keepBody) {
    receipt.delivery = "deferred";
    receipt.reason = id(reason);
  } else if (plan.write && reason && event === "reply") receipt.reason = reason;
  if (plan.write) {
    const updated = await q.one("op.handoff", plan.phase, json(receipt), plan.keepBody ? json(body) : null,
      row.owner_id, row.session_id, row.actor_id, row.request_id, row.state);
    if (!updated) fail("CONFLICT");
  }
  if (event === "claim") return !!plan.claimed;
  if (event === "reply") return !!plan.write;
  return receipt;
}

// The session is already locked in finish/recover. Settle the durable inbox
// in the same commit, even if a transport callback is still outstanding.
export async function closeInjections(q, lease) {
  const rows = await q.all("injection.close", ...scope(lease), lease.runId, key(lease));
  for (const row of rows) await handoff(q, row, "close");
}

export async function expireInjections(q) {
  const rows = await q.all("injection.expired");
  for (const row of rows) await handoff(q, row, "close");
}

// A committed provider event is authoritative even when it races the RPC
// reply. Direct client calls have no workspace operation to settle.
export async function settlePromptDelivery(q, leaseKey, data) {
  if (!["accepted", "applied", "rejected", "unconfirmed"].includes(data.state)) return;
  const rows = await q.all("injection.lock", leaseKey, data.clientRequestId);
  if (rows.length === 1) await handoff(q, rows[0], "commit", { state: data.state });
}

// One snapshot for the operation, lease and deadline. A concurrent close
// cannot supply a terminal status from a different view of the same run.
export async function operationReceipt(q, s, request, signature) {
  const row = await q.one("op.receipt", ...args(s, request));
  if (!row) return null;
  const receipt = read(row, signature);
  if (row.kind === "injection") return handoff(q, row, "inspect", { receipt });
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
    const row = await q.one("injection.active", ...args(s, request));
    if (!row) fail("NOT_FOUND");
    return row;
  }

  async function dispatch(q, s, op, event, options, token = op.leaseKey) {
    const row = await get(q, s, op.receipt);
    return handoff(q, row, event, {
      ...options, matches: row.lease_key === token && row.signature === op.signature,
    });
  }
  return {
    promptInjections(s, runId, limit = 32) {
      return tx(async (q) => {
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) fail("INVALID_INPUT");
        const expected = id(runId);
        const rows = await q.all("injection.inbox", ...scope(s), id(s.actorId), expected, limit);
        return rows.map(row => inboxItem(row, { runId: expected }));
      }, true);
    },
    deferPromptInjection(s, op, body, reason = "VERIFY_RECEIPT", state = "unconfirmed") {
      return tx(q => dispatch(q, s, op, "defer", { state, body, reason }));
    },
    applyPromptInjection(s, request) {
      return tx(async (q) => {
        const runId = id(request.runId);
        const row = await get(q, s, request);
        return handoff(q, row, "apply", {
          matches: row.run_id === runId && read(row).runId === runId,
        });
      });
    },
    claim: (q, op, lease) => dispatch(q, op.scope, op, "claim", {}, key(lease)),
    settle: (q, op, state, reason) => dispatch(q, op.scope, op, "reply", { state, reason }),
  };
}

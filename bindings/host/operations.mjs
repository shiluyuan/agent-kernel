// The SQL transaction owns reservation and settlement. No engine calls in a transaction.
import { digest, fail, id, json, scope, key } from "./store-values.mjs";
import { policy } from "./rust-policy.mjs";
import { createResults, resultsSchema } from "./results.mjs";

import { revisionsSchema, verifyRevision, versionQueries } from "./answer-versions.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { present } from "./workspace-store.mjs";
import { args, find, read, table, where } from "./operations-record.mjs";
import { createQueue, expireQueued, reservePosition, settleQueued } from "./operations-queue.mjs";
import { createInbox, expireInjections, injectionReceipt } from "./operations-injections.mjs";

async function previous(q, s, runId, clock) {
  const [row] = await q(
    "SELECT * FROM ak_host_v1_turns WHERE owner_id=? AND session_id=? ORDER BY first_seq DESC LIMIT 1",
    ...scope(s),
  );
  if (row?.run_id !== id(runId)) fail("CONFLICT");
  const delivery = await checkDelivery(q, s, runId, clock);
  if (!delivery.canResume || delivery.tasks.some((task) => task.required && !task.answer))
    fail("CONFLICT");
  return { turn: present(row, true), delivery };
}

export const operationsSchema = [
  ...resultsSchema,
  ...revisionsSchema,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_queue_clock (
     owner_id TEXT NOT NULL, session_id TEXT NOT NULL, stamp BIGINT NOT NULL,
     PRIMARY KEY (owner_id,session_id))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_operations (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    request_id TEXT NOT NULL, signature TEXT NOT NULL, kind TEXT NOT NULL,
    state TEXT NOT NULL, run_id TEXT, lease_key TEXT, receipt TEXT NOT NULL,
    body TEXT, reserved TEXT UNIQUE, created BIGINT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY(owner_id,session_id,actor_id,request_id))`,
  "CREATE INDEX IF NOT EXISTS ak_host_v1_waiting ON ak_host_v1_operations (state,created)",
  "CREATE INDEX IF NOT EXISTS ak_host_v1_dispatch ON ak_host_v1_operations (lease_key,state)",
  `CREATE INDEX IF NOT EXISTS ak_host_v1_live_inbox ON ak_host_v1_operations
    (owner_id,session_id,actor_id,run_id,created,request_id)
    WHERE kind='injection' AND state IN ('submitted','deferred')`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_queue_head ON ak_host_v1_operations
    (owner_id,session_id,created,actor_id,request_id) WHERE state='queued'`,
  `CREATE INDEX IF NOT EXISTS ak_host_v1_run_identity ON ak_host_v1_runs
    (owner_id,session_id,run_id)`,
];

async function insert(q, s, op, clock, lock) {
  let created, now;
  if (op.receipt.state === "queued" || op.kind === "injection") {
    const position = await reservePosition(q, s, op, clock, lock);
    if (position.old) return position.old;
    ({ created, now } = position);
  } else {
    const [time] = await q("SELECT " + clock + " AS stamp");
    created = now = Number(time.stamp);
  }
  const { receipt, signature, kind, body, lease, unique, expires } = op;
  const [row] = await q(
    "INSERT INTO " +
      table +
      " (owner_id,session_id,actor_id,request_id,signature,kind,state,run_id,lease_key,receipt,body,reserved,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING request_id",
    ...args(s, receipt),
    signature,
    kind,
    kind === "injection" && op.deferred ? "deferred" : receipt.state,
    receipt.runId ?? null,
    lease ? key(lease) : null,
    json(receipt),
    body ? json(body) : null,
    unique ?? null,
    created,
    op.ttl ? now + op.ttl : (expires ?? 0),
  );
  if (!row) {
    const old = read(await find(q, s, receipt), signature);
    if (!old) fail("CONFLICT");
    return old;
  }
  return receipt;
}

// Called by HostStore.begin under the same session lock as the new run.
export async function attachSubmission(q, request, dbClock, lock) {
  const op = request.submission;
  if (!op) return;
  const receipt = { ...op.receipt, state: "accepted", runId: request.runId };
  await verifyRevision(q, request, dbClock, lock);
  if (op.resume) {
    // Re-check under the session lock. A new turn, another attempt, or
    // a changed tool receipt invalidates an earlier continuation snapshot.
    const proof = await previous(q, request, op.resume.runId, dbClock);
    if (digest(proof) !== op.resume.proof || op.receipt.questionId !== proof.turn.questionId)
      fail("CONFLICT");
  }
  if (op.queued) {
    if (!(await settleQueued(q, request, op, receipt, dbClock, lock))) fail("BUSY");
  } else {
    const saved = await insert(
      q,
      request,
      { receipt, kind: "turn", signature: op.signature },
      dbClock,
    );
    if (saved.runId !== request.runId) fail("CONFLICT");
  }
}
function unpack(row) {
  return {
    scope: { ownerId: row.owner_id, sessionId: row.session_id, actorId: row.actor_id },
    receipt: read(row),
    body: JSON.parse(row.body),
    signature: row.signature,
    kind: row.kind,
    expires: Number(row.expires),
    leaseKey: row.lease_key,
  };
}
export function createOperations(tx, lockSession, dbClock, lock) {
  const now = async (q) => Number((await q("SELECT " + dbClock + " AS stamp"))[0].stamp);
  const { claim, settle, ...inbox } = createInbox(tx, dbClock, lock);
  return {
    ...createResults(tx, lockSession, dbClock),
    operations: {
      ...versionQueries(tx, dbClock),
      ...createQueue(tx, dbClock, lock),
      ...inbox,
      now: () => tx(now, true),
      previous: (s, runId) => tx((q) => previous(q, s, runId, dbClock), true),
      receipt(s, r, signature) {
        return tx(async (q) => {
          const row = await find(q, s, r);
          const receipt = read(row, signature);
          if (row?.kind === "injection") return injectionReceipt(q, row, dbClock);
          if (
            !row ||
            (!["submitted", "dispatching", "queued"].includes(row.state) &&
              !(row.kind === "cancel" && row.state === "unconfirmed"))
          )
            return receipt;
          let status = "running";
          if (row.lease_key) {
            const [run] = await q(
              "SELECT status FROM ak_host_v1_runs WHERE lease_key=?",
              row.lease_key,
            );
            status = run?.status;
          }
          const result = policy().session_receipt(
            row.state === "dispatching" || receipt.state === "unconfirmed",
            row.kind === "cancel",
            status === "running",
            status === "cancelled",
            status === "interrupted",
            Number(row.expires) <= (await now(q)),
          );
          const state = [receipt.state, "expired", "unconfirmed", "accepted"][result];
          if (!state) fail("CONFLICT");
          return { ...receipt, state };
        }, true);
      },
      enqueue(s, op) {
        return tx(async (q) => {
          if (!op.lease) return insert(q, s, { ...op, kind: op.kind ?? "turn" }, dbClock, lock);
          await lockSession(q, op.lease);
          const unique = ["approve", "answer"].includes(op.kind)
            ? digest([key(op.lease), op.body.requestId])
            : op.kind === "injection"
              ? digest([key(op.lease), "injection", op.body.clientRequestId])
              : undefined;
          return insert(q, s, { ...op, unique }, dbClock, lock);
        });
      },
      async waiting(lease) {
        return tx(async (q) => {
          const rows = lease
            ? await q(
                "SELECT * FROM " +
                  table +
                  " WHERE lease_key=? AND state='submitted' AND expires>" + dbClock +
                  " ORDER BY created,request_id LIMIT 20",
                key(lease),
              )
            : await q(`SELECT * FROM ak_host_v1_operations o WHERE o.kind='turn' AND o.state='queued' AND o.expires>${dbClock}
       AND NOT EXISTS(SELECT 1 FROM ak_host_v1_sessions s WHERE s.owner_id=o.owner_id AND s.session_id=o.session_id AND s.active_lease IS NOT NULL)
       AND NOT EXISTS(SELECT 1 FROM ak_host_v1_operations p WHERE p.owner_id=o.owner_id AND p.session_id=o.session_id AND p.state='queued' AND p.expires>${dbClock} AND
         (p.created<o.created OR (p.created=o.created AND (p.actor_id<o.actor_id OR (p.actor_id=o.actor_id AND p.request_id<o.request_id)))))
       ORDER BY created,actor_id,request_id LIMIT 32`);
          return rows.map(unpack);
        }, true);
      },
      claim(lease, op) {
        return tx(async (q) => {
          await lockSession(q, lease);
          if (op.kind === "injection") return claim(q, op, lease);
          const rows = await q(
            "UPDATE " +
              table +
              " SET state='dispatching',body=NULL" +
              where +
              " AND lease_key=? AND state='submitted' RETURNING request_id",
            ...args(op.scope, op.receipt),
            key(lease),
          );
          return rows.length === 1;
        });
      },
      settle(op, state, reason, delivery) {
        const receipt = {
          ...op.receipt,
          state,
          ...(reason ? { reason } : {}),
          ...(delivery ? { delivery } : {}),
        };
        return tx(async (q) => {
          if (op.kind === "injection") return settle(q, op, state, reason);
          if (!op.leaseKey) return settleQueued(q, op.scope, op, receipt, dbClock, lock);
          // Serialize against lease recovery. A paused worker cannot acknowledge a
          // decision after its generation was interrupted or replaced.
          const [session] = await q(
            "SELECT active_lease FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?" +
              lock,
            ...scope(op.scope),
          );
          const [run] = await q(
            "SELECT status FROM ak_host_v1_runs WHERE lease_key=?",
            op.leaseKey,
          );
          if (
            !run ||
            run.status === "interrupted" ||
            (session.active_lease && key(JSON.parse(session.active_lease)) !== op.leaseKey)
          )
            return false;
          const [row] = await q(
            "UPDATE " +
              table +
              " SET state=?,receipt=?,body=NULL,reserved=CASE WHEN ?=1 THEN NULL ELSE reserved END" +
              where +
              " AND signature=? AND state=? RETURNING request_id",
            state,
            json(receipt),
            ["rejected", "expired"].includes(state) ? 1 : 0,
            ...args(op.scope, op.receipt),
            op.signature,
            "dispatching",
          );
          return !!row;
        });
      },
      expire() {
        return tx(async (q) => {
          await expireQueued(q, dbClock, lock);
          await expireInjections(q, dbClock, lock);
          await q(`UPDATE ak_host_v1_operations SET state='accepted',body=NULL
      WHERE kind='cancel' AND state IN ('dispatching','unconfirmed')
      AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status='cancelled')`);
          await q(`UPDATE ak_host_v1_operations SET state=CASE WHEN state='dispatching' THEN 'unconfirmed' ELSE 'expired' END,body=NULL,
      reserved=CASE WHEN state='dispatching' THEN reserved ELSE NULL END
      WHERE kind<>'injection' AND ((state IN ('submitted','dispatching') AND expires<=${dbClock})
      OR (state='submitted' AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status<>'running')))`);
        });
      },
    },
  };
}

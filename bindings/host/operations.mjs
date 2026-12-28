// The SQL transaction owns reservation and settlement. No engine calls in a transaction.
import { digest, fail, id, json, scope, key } from "./store-values.mjs";
import { createResults, resultsSchema } from "./results.mjs";

import { revisionsSchema, verifyRevision, versionQueries } from "./answer-versions.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { present } from "./workspace-store.mjs";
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
const table = "ak_host_v1_operations";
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
];
const where = " WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=?";
const args = (s, r) => [...scope(s), id(s.actorId), id(r.clientRequestId)];
const find = async (q, s, r) => (await q("SELECT * FROM " + table + where, ...args(s, r)))[0];
function read(row, signature) {
  if (!row) return null;
  if (signature && row.signature !== signature) fail("CONFLICT");
  const receipt = JSON.parse(row.receipt);
  return {
    ...receipt,
    state:
      row.kind === "injection" && receipt.state === "unconfirmed"
        ? "unconfirmed"
        : row.state,
  };
}
async function insert(q, s, op, clock) {
  const [time] = await q("SELECT " + clock + " AS stamp");
  const now = Number(time.stamp);
  let created = now;
  // Order accepted queue entries by database serialization even in the same millisecond.
  if (op.receipt.state === "queued" || op.kind === "injection") {
    if (op.position === "next") {
      // A next turn belongs after the active run and before every already
      // queued turn. The active run is never touched here. Keeping the
      // position in the durable table also makes this survive restart and
      // multiple workers.
      const [head] = await q(
        "SELECT MIN(created) AS created FROM ak_host_v1_operations WHERE owner_id=? AND session_id=? AND state='queued' AND expires>" + clock,
        ...scope(s),
      );
      if (head?.created !== null && head?.created !== undefined) {
        created = Number(head.created) - 1;
        const [clockRow] = await q(
          "SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?",
          ...scope(s),
        );
        const nextStamp = Math.max(Number(clockRow?.stamp ?? 0), now) + 1;
        await q(
          "INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) VALUES(?,?,?) ON CONFLICT (owner_id,session_id) DO UPDATE SET stamp=excluded.stamp",
          ...scope(s),
          nextStamp,
        );
      } else {
        const [row] = await q(
          `INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) VALUES(?,?,?)
          ON CONFLICT (owner_id,session_id) DO UPDATE SET stamp=CASE
           WHEN ak_host_v1_queue_clock.stamp>=excluded.stamp THEN ak_host_v1_queue_clock.stamp+1
           ELSE excluded.stamp END RETURNING stamp`,
          ...scope(s),
          now,
        );
        created = Number(row.stamp);
      }
    } else {
      const [row] = await q(
        `INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) VALUES(?,?,?)
        ON CONFLICT (owner_id,session_id) DO UPDATE SET stamp=CASE
         WHEN ak_host_v1_queue_clock.stamp>=excluded.stamp THEN ak_host_v1_queue_clock.stamp+1
         ELSE excluded.stamp END RETURNING stamp`,
        ...scope(s),
        now,
      );
      created = Number(row.stamp);
    }
  }
  const { receipt, signature, kind, body, lease, unique, expires } = op;
  const [row] = await q(
    "INSERT INTO " +
      table +
      " (owner_id,session_id,actor_id,request_id,signature,kind,state,run_id,lease_key,receipt,body,reserved,created,expires) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING RETURNING request_id",
    ...args(s, receipt),
    signature,
    kind,
    receipt.state,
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

// Commit the provider receipt under the same lock as its source event. It can
// arrive before the provisional RPC reply or after it, and only the current
// lease may settle an operation. Direct client calls have no workspace row.
export async function settlePromptDelivery(q, leaseKey, data) {
  const state = data.state === "accepted" || data.state === "applied" ? "applied" : data.state;
  if (!["applied", "rejected", "unconfirmed"].includes(state)) return;
  const filter = " WHERE lease_key=? AND request_id=? AND kind='injection' AND state IN ('dispatching','accepted')";
  const rows = await q("SELECT * FROM " + table + filter, leaseKey, data.clientRequestId);
  if (rows.length !== 1) return;
  const receipt = { ...read(rows[0]), state };
  if (state === "applied") receipt.delivery = "applied";
  await q(
    "UPDATE " + table + " SET state=?,receipt=?,body=NULL" + filter,
    state, json(receipt), leaseKey, data.clientRequestId,
  );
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
    const rows = await q(
      "UPDATE " +
        table +
        " SET state='accepted', run_id=?, receipt=?, body=NULL" +
        where +
        " AND signature=? AND state='queued' AND expires>" +
        dbClock +
        " RETURNING request_id",
      request.runId,
      json(receipt),
      ...args(request, receipt),
      op.signature,
    );
    if (!rows.length) fail("CONFLICT");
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
function queueRow(row, position) {
  const receipt = read(row);
  const body = row.body ? JSON.parse(row.body) : {};
  const input = body.input ?? {};
  return {
    clientRequestId: receipt.clientRequestId,
    text: typeof input.text === "string" ? input.text : "",
    createdAt: Number(row.created),
    position,
    receipt,
  };
}
export function createOperations(tx, lockSession, dbClock, lock) {
  const now = async (q) => Number((await q("SELECT " + dbClock + " AS stamp"))[0].stamp);
  return {
    ...createResults(tx, lockSession, dbClock),
    operations: {
      ...versionQueries(tx, dbClock),
      now: () => tx(now, true),
      previous: (s, runId) => tx((q) => previous(q, s, runId, dbClock), true),
      receipt(s, r, signature) {
        return tx(async (q) => {
          const row = await find(q, s, r);
          const receipt = read(row, signature);
          if (
            !row ||
            (!["submitted", "dispatching", "queued"].includes(row.state) &&
              !(row.kind === "cancel" && row.state === "unconfirmed"))
          )
            return receipt;
          const pending = ["dispatching", "unconfirmed"].includes(row.state);
          const retainedInjection =
            row.kind === "injection" && receipt.state === "unconfirmed";
          if (row.lease_key) {
            const [run] = await q(
              "SELECT status FROM ak_host_v1_runs WHERE lease_key=?",
              row.lease_key,
            );
            if (run?.status !== "running") {
              if (row.kind === "cancel" && pending)
                return {
                  ...receipt,
                  state:
                    run?.status === "cancelled"
                      ? "accepted"
                      : run?.status === "interrupted"
                        ? "unconfirmed"
                        : "expired",
                };
              return { ...receipt, state: pending ? "unconfirmed" : "expired" };
            }
          }
          return {
            ...receipt,
            state:
              Number(row.expires) <= (await now(q))
                ? pending
                  ? "unconfirmed"
                  : "expired"
                : pending
                  ? "unconfirmed"
                  : retainedInjection
                    ? "unconfirmed"
                    : row.state,
          };
        }, true);
      },
      enqueue(s, op) {
        return tx(async (q) => {
          if (!op.lease) return insert(q, s, { ...op, kind: op.kind ?? "turn" }, dbClock);
          await lockSession(q, op.lease);
          const unique = ["approve", "answer"].includes(op.kind)
            ? digest([key(op.lease), op.body.requestId])
            : op.kind === "injection"
              ? digest([key(op.lease), "injection", op.body.clientRequestId])
              : undefined;
          return insert(q, s, { ...op, unique }, dbClock);
        });
      },
      async waiting(lease) {
        return tx(async (q) => {
          const rows = lease
            ? await q(
                "SELECT * FROM " +
                  table +
                  " WHERE lease_key=? AND state='submitted' ORDER BY created,request_id LIMIT 20",
                key(lease),
              )
            : await q(`SELECT * FROM ak_host_v1_operations o WHERE o.kind='turn' AND o.state='queued'
       AND NOT EXISTS(SELECT 1 FROM ak_host_v1_sessions s WHERE s.owner_id=o.owner_id AND s.session_id=o.session_id AND s.active_lease IS NOT NULL)
       AND NOT EXISTS(SELECT 1 FROM ak_host_v1_operations p WHERE p.owner_id=o.owner_id AND p.session_id=o.session_id AND p.state='queued' AND
         (p.created<o.created OR (p.created=o.created AND (p.actor_id<o.actor_id OR (p.actor_id=o.actor_id AND p.request_id<o.request_id)))))
       ORDER BY created,actor_id,request_id LIMIT 32`);
          return rows.map(unpack);
        }, true);
      },
      promptInjections(s, runId, limit = 32) {
        return tx(async (q) => {
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) fail("INVALID_INPUT");
          const rows = await q(
            "SELECT * FROM " + table +
              " WHERE owner_id=? AND session_id=? AND actor_id=? AND kind='injection' AND state='submitted' AND expires>" + dbClock +
              " ORDER BY created,request_id LIMIT 128",
            ...scope(s),
            id(s.actorId),
          );
          const expected = id(runId);
          return rows
            .map((row) => ({ row, body: row.body ? JSON.parse(row.body) : {} }))
            .filter(({ body }) => body.runId === expected)
            .slice(0, limit)
            .map(({ row, body }) => ({
              clientRequestId: read(row).clientRequestId,
              runId: expected,
              text: typeof body.text === "string" ? body.text : "",
              createdAt: Number(row.created),
              receipt: read(row),
            }));
        }, true);
      },
      deferPromptInjection(
        s,
        op,
        body,
        reason = "VERIFY_RECEIPT",
        state = "unconfirmed",
      ) {
        return tx(async (q) => {
          const requestId = id(op.receipt.clientRequestId);
          const [row] = await q(
            "SELECT * FROM " + table +
              " WHERE owner_id=? AND session_id=? AND actor_id=? AND kind='injection' AND request_id=?",
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          if (!row) fail("NOT_FOUND");
          if (row.state !== "dispatching") return read(row);
          const current = read(row);
          const receipt = {
            ...current,
            state: state === "submitted" ? "submitted" : "unconfirmed",
            delivery: "deferred",
            reason: id(reason),
          };
          await q(
            "UPDATE " + table + " SET state='submitted',lease_key=NULL,receipt=?,body=? WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND kind='injection' AND state='dispatching'",
            json(receipt),
            json(body),
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          return receipt;
        });
      },
      applyPromptInjection(s, request) {
        return tx(async (q) => {
          const requestId = id(request.clientRequestId);
          const expectedRunId = id(request.runId);
          const [row] = await q(
            "SELECT * FROM " + table +
              " WHERE owner_id=? AND session_id=? AND actor_id=? AND kind='injection' AND request_id=?",
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          if (!row) fail("NOT_FOUND");
          const current = read(row);
          if (current.runId !== expectedRunId) fail("STALE_LEASE");
          if (row.state === "applied") return current;
          if (row.state !== "submitted") fail("CONFLICT");
          const receipt = {
            ...current,
            state: "applied",
            delivery: "applied",
          };
          await q(
            "UPDATE " + table + " SET state='applied',receipt=?,body=NULL WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND kind='injection' AND state='submitted'",
            json(receipt),
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          return receipt;
        });
      },
      queued(s) {
        return tx(async (q) => {
          const rows = await q(
            "SELECT * FROM " + table +
              " WHERE owner_id=? AND session_id=? AND actor_id=? AND state='queued' AND expires>" + dbClock +
              " ORDER BY created,request_id",
            ...scope(s),
            id(s.actorId),
          );
          return rows.map((row, index) => queueRow(row, index));
        }, true);
      },
      queueRevision(s) {
        return tx(async (q) => {
          const [row] = await q(
            "SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?",
            ...scope(s),
          );
          return Number(row?.stamp ?? 0);
        }, true);
      },
      reorderQueued(s, request) {
        return tx(async (q) => {
          const rows = await q(
            "SELECT * FROM " + table +
              " WHERE owner_id=? AND session_id=? AND actor_id=? AND state='queued' AND expires>" + dbClock +
              " ORDER BY created,request_id",
            ...scope(s),
            id(s.actorId),
          );
          const [clock] = await q("SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?", ...scope(s));
          const currentRevision = Number(clock?.stamp ?? 0);
          if (request.expectedQueueRevision !== undefined && Number(request.expectedQueueRevision) !== currentRevision)
            fail("CONFLICT");
          const target = id(request.queueRequestId);
          const from = rows.findIndex((row) => read(row).clientRequestId === target);
          if (from < 0) fail("NOT_FOUND");
          const anchor = request.beforeRequestId ?? request.afterRequestId;
          // Dragging an item onto itself is a valid no-op. Keeping this
          // idempotent avoids a transient NOT_FOUND when clients emit the
          // final drop target before they detect that the index did not move.
          if (anchor !== undefined && id(anchor) === target)
            return {
              state: "accepted",
              revision: currentRevision,
              items: rows.map((row, index) => queueRow(row, index)),
            };
          const [item] = rows.splice(from, 1);
          if (anchor !== undefined) {
            const at = rows.findIndex((row) => read(row).clientRequestId === id(anchor));
            if (at < 0) fail("NOT_FOUND");
            rows.splice(request.beforeRequestId !== undefined ? at : at + 1, 0, item);
          } else rows.push(item);
          const maxCreated = rows.reduce((max, row) => Math.max(max, Number(row.created)), 0);
          let stamp = Math.max(Number(clock?.stamp ?? 0), maxCreated, Number(await now(q))) + 1;
          await q(
            "INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) VALUES(?,?,?) ON CONFLICT (owner_id,session_id) DO UPDATE SET stamp=excluded.stamp",
            ...scope(s),
            stamp + rows.length - 1,
          );
          for (const row of rows) {
            await q(
              "UPDATE " + table + " SET created=? WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND state='queued'",
              stamp++,
              ...args(s, read(row)),
            );
          }
          return {
            state: "accepted",
            revision: stamp - 1,
            items: rows.map((row, index) =>
              queueRow({ ...row, created: stamp - rows.length + index }, index),
            ),
          };
        });
      },
      cancelQueued(s, request) {
        return tx(async (q) => {
          const requestId = id(request.queueRequestId);
          const [row] = await q(
            "SELECT * FROM " + table + " WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=?",
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          if (!row) fail("NOT_FOUND");
          const current = read(row);
          if (row.state !== "queued") return current;
          const receipt = { ...current, state: "cancelled", reason: "user_cancelled" };
          const [clock] = await q("SELECT stamp FROM ak_host_v1_queue_clock WHERE owner_id=? AND session_id=?", ...scope(s));
          const revision = Math.max(Number(clock?.stamp ?? 0), Number(await now(q))) + 1;
          receipt.queueRevision = revision;
          await q(
            "UPDATE " + table + " SET state='cancelled',receipt=?,body=NULL,reserved=NULL WHERE owner_id=? AND session_id=? AND actor_id=? AND request_id=? AND state='queued'",
            json(receipt),
            ...scope(s),
            id(s.actorId),
            requestId,
          );
          await q(
            "INSERT INTO ak_host_v1_queue_clock(owner_id,session_id,stamp) VALUES(?,?,?) ON CONFLICT (owner_id,session_id) DO UPDATE SET stamp=excluded.stamp",
            ...scope(s),
            revision,
          );
          return receipt;
        });
      },
      claim(lease, op) {
        return tx(async (q) => {
          await lockSession(q, lease);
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
          if (op.leaseKey) {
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
          }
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
            op.leaseKey ? "dispatching" : "queued",
          );
          return !!row;
        });
      },
      expire() {
        return tx(async (q) => {
          await q(`UPDATE ak_host_v1_operations SET state='accepted',body=NULL
      WHERE kind='cancel' AND state IN ('dispatching','unconfirmed')
      AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status='cancelled')`);
          await q(`UPDATE ak_host_v1_operations SET state=CASE WHEN state='dispatching' THEN 'unconfirmed' ELSE 'expired' END,body=NULL,
      reserved=CASE WHEN state='dispatching' THEN reserved ELSE NULL END
      WHERE (state IN ('queued','submitted','dispatching') AND expires<=${dbClock})
      OR (state='submitted' AND EXISTS(SELECT 1 FROM ak_host_v1_runs r WHERE r.lease_key=ak_host_v1_operations.lease_key AND r.status<>'running'))`);
        });
      },
    },
  };
}

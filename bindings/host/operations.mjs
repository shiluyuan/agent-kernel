// The SQL transaction owns reservation and settlement. No engine calls in a transaction.
import { digest, fail, id, json, scope, key } from "./store-values.mjs";
import { createResults } from "./results.mjs";

import { verifyRevision, versionQueries } from "./answer-versions.mjs";
import { checkDelivery } from "./results-tasks.mjs";
import { args, find, read } from "./operations-record.mjs";
import { createQueue, expireQueued, reservePosition, settleQueued } from "./operations-queue.mjs";
import { createInbox, expireInjections, operationReceipt } from "./operations-injections.mjs";

async function previous(q, s, runId) {
  const row = await q.one("turn.previous", ...scope(s));
  if (row?.runId !== id(runId)) fail("CONFLICT");
  const delivery = await checkDelivery(q, s, runId);
  if (!delivery.canResume || delivery.tasks.some((task) => task.required && !task.answer))
    fail("CONFLICT");
  return { turn: { ...row }, delivery };
}

async function insert(q, s, op) {
  let created, now;
  if (op.receipt.state === "queued" || op.kind === "injection") {
    const position = await reservePosition(q, s, op);
    if (position.old) return position.old;
    ({ created, now } = position);
  } else {
    created = now = await q.now();
  }
  const { receipt, signature, kind, body, lease, unique, expires } = op;
  const row = await q.one("op.create", ...args(s, receipt), signature, kind,
    kind === "injection" && op.deferred ? "deferred" : receipt.state,
    receipt.runId ?? null, lease ? key(lease) : null, json(receipt),
    body ? json(body) : null, unique ?? null, created, op.ttl ? now + op.ttl : (expires ?? 0));
  if (!row) {
    const old = read(await find(q, s, receipt), signature);
    if (!old) fail("CONFLICT");
    return old;
  }
  return receipt;
}

// Called by HostStore.begin under the same session lock as the new run.
export async function attachSubmission(q, request) {
  const op = request.submission;
  if (!op) return;
  const receipt = { ...op.receipt, state: "accepted", runId: request.runId };
  await verifyRevision(q, request);
  if (op.resume) {
    // Re-check under the session lock. A new turn, another attempt, or
    // a changed tool receipt invalidates an earlier continuation snapshot.
    const proof = await previous(q, request, op.resume.runId);
    if (digest(proof) !== op.resume.proof || op.receipt.questionId !== proof.turn.questionId)
      fail("CONFLICT");
  }
  if (op.queued) {
    if (!(await settleQueued(q, request, op, receipt))) fail("BUSY");
  } else {
    const saved = await insert(
      q,
      request,
      { receipt, kind: "turn", signature: op.signature },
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
export function createOperations(tx, lockSession) {
  const { claim, settle, ...inbox } = createInbox(tx);
  return {
    ...createResults(tx, lockSession),
    operations: {
      ...versionQueries(tx),
      ...createQueue(tx),
      ...inbox,
      now: () => tx(q => q.now(), true),
      previous: (s, runId) => tx((q) => previous(q, s, runId), true),
      receipt: (s, r, signature) => tx(
        q => operationReceipt(q, s, r, signature), true,
      ),
      enqueue(s, op) {
        return tx(async (q) => {
          if (!op.lease) return insert(q, s, { ...op, kind: op.kind ?? "turn" });
          await lockSession(q, op.lease);
          const unique = ["approve", "answer"].includes(op.kind)
            ? digest([key(op.lease), op.body.requestId])
            : op.kind === "injection"
              ? digest([key(op.lease), "injection", op.body.clientRequestId])
              : undefined;
          return insert(q, s, { ...op, unique });
        });
      },
      async waiting(lease) {
        return tx(async (q) => {
          const rows = lease
            ? await q.all("op.submitted", key(lease))
            : await q.all("op.waiting");
          return rows.map(unpack);
        }, true);
      },
      claim(lease, op) {
        return tx(async (q) => {
          await lockSession(q, lease);
          if (op.kind === "injection") return claim(q, op, lease);
          const rows = await q.all("op.dispatch", ...args(op.scope, op.receipt), key(lease), op.signature);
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
          if (!op.leaseKey) return settleQueued(q, op.scope, op, receipt);
          // Serialize against lease recovery. A paused worker cannot acknowledge a
          // decision after its generation was interrupted or replaced.
          const session = await q.one("session.active", ...scope(op.scope));
          const run = await q.one("op.status", op.leaseKey);
          if (
            !run ||
            run.status === "interrupted" ||
            (session.active_lease && key(JSON.parse(session.active_lease)) !== op.leaseKey)
          )
            return false;
          const row = await q.one("op.settle", state, json(receipt), ["rejected", "expired"].includes(state) ? 1 : 0,
            ...args(op.scope, op.receipt), op.signature, "dispatching");
          return !!row;
        });
      },
      expire() {
        return tx(async (q) => {
          await expireQueued(q);
          await expireInjections(q);
          await q.run("op.accept");
          await q.run("op.recover");
        });
      },
    },
  };
}

// All mutations lock one session before inspecting its lease or writing any
// derived facts. Never perform network I/O inside a store transaction.
import { sourceError } from "../contracts.generated.mjs";
import { decide, policy } from "../rust-policy.mjs";
import { offerAction, statusTag } from "../decisions.mjs";
import { sqlite, postgres } from "./store-sql.mjs";
import { createMemoryStore, verifyMemoryFence } from "./store-memories.mjs";
import { attachSubmission, createOperations } from "../operations.mjs";
import { closeInjections, settlePromptDelivery } from "../operations-injections.mjs";
import { projectWorkspace } from "./store-workspace-index.mjs";
import { createWorkspaceStore } from "../workspace-store.mjs";
import { createSupervisorStore } from "../supervisor-store.mjs";
import { tools } from "./store-tools.mjs";
import { reserveNative, settleNative } from "../native-resume.mjs";
import { digest, fail, id, identity, json, key, number, scope } from "./store-values.mjs";

export async function openSqliteStore(filename = ":memory:") {
  return create(await sqlite(filename));
}

export async function openPostgresStore(pool) {
  return create(await postgres(pool));
}

const active = (row) => (row?.active_lease ? JSON.parse(row.active_lease) : null);
const cursor = (row) => number(Number(row?.cursor_seq ?? 0));
function settlement(status, fact, nativeSessionId) {
  const data = fact?.data;
  const plan = decide("ledger", "close", {
    status: statusTag(status), outcome: statusTag(data?.outcome), confirmed: data?.cleanup === "confirmed",
    hasOutcome: data?.outcome !== undefined, hasCleanup: data?.cleanup !== undefined,
    versioned: fact?.eventVersion !== undefined,
  });
  if (plan.error) fail(plan.error);
  return {
    status, confirmed: plan.confirmed,
    native: plan.resume && nativeSessionId != null ? id(nativeSessionId, true) : null,
  };
}

function drafts(events) {
  if (!Array.isArray(events)) fail();
  return events.map((event) => {
    id(event.type);
    return json(event);
  });
}

function checkFact(lease, fact) {
  // Unversioned v1 integrations historically omitted scope on run facts.
  // Never infer a scope when a client explicitly sends a version.
  const problem = sourceError(fact, lease, true);
  if (problem === "scope") fail("STALE_LEASE");
  if (problem) fail();
  return fact.runtimeSequence;
}

function outboxId(ownerId, sessionId, seq) {
  return digest({ ownerId, sessionId, seq });
}

function createOutbox(tx) {
  return {
    async pending(limit = 100) {
      if (!number(limit) || limit > 1000) fail("INVALID_LIMIT");
      return tx(async q => q.all("outbox.pending", limit), true);
    },
    async claim(workerId, limit = 100) {
      id(workerId);
      if (!number(limit) || limit > 1000) fail("INVALID_LIMIT");
      return tx(async q => {
        const rows = await q.all("outbox.ready", limit);
        const claimed = [];
        for (const row of rows) {
          const result = await q.run("outbox.claim", workerId, row.outbox_id);
          if (result.length === 1) claimed.push({ ...row, status: "claimed", claimed_by: workerId });
        }
        return claimed;
      });
    },
    async acknowledge(workerId, outboxIdValue) {
      id(workerId);
      id(outboxIdValue);
      return tx(async q => (await q.run("outbox.ack", outboxIdValue, workerId)).length === 1);
    },
    async fail(workerId, outboxIdValue, retryAfterMs = 1000) {
      id(workerId);
      id(outboxIdValue);
      if (!number(retryAfterMs) || retryAfterMs > 86400000) fail("INVALID_RETRY");
      return tx(async q => (await q.run("outbox.fail", retryAfterMs, outboxIdValue, workerId)).length === 1);
    },
    async read(outboxIdValue) {
      id(outboxIdValue);
      return tx(async q => await q.one("outbox.read", outboxIdValue), true);
    },
  };
}

// Only advance the cursor after projecting the complete batch. Terminal ACKs
// also cover tool settlement, inbox retirement and the resume binding.
async function persist(q, row, lease, events, plan) {
  const ids = scope(lease), { request, status, retired } = plan;
  let next = cursor(row);
  const appended = events.map(payload => ({ seq: number(++next), payload }));
  await q.batch("event.append", appended, item => [...ids, item.seq, item.payload]);
  await q.batch("outbox.enqueue", appended, item => [
    outboxId(ids[0], ids[1], item.seq), ids[0], ids[1], item.seq, "kernel.event", item.payload,
  ]);
  if (events.length || request || status || retired)
    await projectWorkspace(q, row, lease, events, plan);
  if (request) return q.run("session.start", json(lease), request.leaseMs ?? null, next, ...ids);
  if (!status) return q.run("session.advance", next, ...ids);
  const token = key(lease);
  await q.run("tools.uncertain", token);
  await q.run("run.close", status, token);
  await closeInjections(q, lease);
  const legacy = await settleNative(q, lease, status, plan.native ?? null, next, plan.confirmed);
  await q.run("session.close", next, legacy, ...ids);
}

function create(db) {
  let closed = false;
  const tx = async (...args) => {
    if (closed) fail("CLOSED");
    return db.transaction(...args);
  };

  async function lockSession(q, lease, requireActive = true) {
    const row = await q.one("session.lock", ...scope(lease));
    if (row?.active_lease === json(lease)) return row;
    if (!row || requireActive) fail("STALE_LEASE");
    const prior = await q.one("run.status", key(lease), lease.runId);
    if (!prior) fail("STALE_LEASE");
    return { ...row, prior: prior.status };
  }

  const locked = (lease, active, work) =>
    tx(async q => work(q, await lockSession(q, lease, active)));

  return {
    scopedNativeResume: true,
    perLeaseExpiry: true,
    ...tools(tx, locked),
    ...createOperations(tx, lockSession),
    workspace: createWorkspaceStore(tx),
    supervisor: createSupervisorStore(tx, locked),
    outbox: createOutbox(tx),
    memories: createMemoryStore(tx),
    async begin(ref) {
      const lease = identity(ref);
      const ids = scope(lease);
      const token = key(lease);
      const requestId = id(ref.clientRequestId);
      const { input, leaseMs, actorId, questionId, nativeResume, submission, visibleSessionIds } = ref;
      // Freeze only the authority and submission facts. Events and input are
      // already serialized separately before entering the transaction.
      const request = structuredClone({
        ...lease, actorId, questionId, nativeResume, submission, visibleSessionIds, leaseMs,
      });
      if (leaseMs !== undefined && (!number(leaseMs) || leaseMs > 86400000)) fail();
      if (!(typeof input === "string" ? input.trim() : input && typeof input === "object"))
        fail();
      const hash = digest(input);
      const title = String(ref.title ?? (typeof input === "string" ? input : ""))
        .replaceAll("\0", "").trim().toWellFormed();
      const events = drafts(ref.events ?? []);
      return tx(async (q) => {
        await q.run("session.create", ...ids, Array.from(title).slice(0, 50).join(""));
        const row = await q.one("session.lock", ...ids);
        const existing = await q.one("run.prior", ...ids, requestId);
        if (existing) {
          const { input_hash, status, ...prior } = existing;
          if (input_hash !== hash) fail("CONFLICT");
          return { created: false, nativeSessionId: null, status, lease: { ...lease, ...prior } };
        }
        if (row.active_lease) fail("BUSY");
        const nativeSessionId = await reserveNative(q, lease, row, request.nativeResume);
        const rowKey = await q.one("run.create", token, ...ids, lease.runId, lease.executionId, lease.epoch, requestId, hash);
        if (!rowKey) fail("CONFLICT");
        await verifyMemoryFence(q, request);
        await attachSubmission(q, request);
        await persist(q, row, lease, events, { request });
        return { created: true, lease, nativeSessionId, status: "running" };
      });
    },

    async commit(ref, fact, events = [], close) {
      if (close && fact.type !== "run.closed") fail();
      const end = close && settlement(close.status, fact, close.nativeSessionId);
      const lease = identity(ref);
      const token = key(lease);
      const seq = checkFact(lease, fact);
      const hash = digest(fact);
      const kind = fact.scope === "run" && fact.type;
      const injection = kind === "prompt.injection" && { ...fact.data };
      const retired = kind && offerAction(kind) === "withdraw" && fact.data?.requestId;
      const payloads = drafts(events);
      return locked(lease, !close, async (q, row) => {
        const run = await q.one("run.cursor", token);
        const action = policy().event_sequence(BigInt(seq), BigInt(run.through_seq), false);
        if (action === 1) {
          const prior = await q.one("event.digest", token, seq);
          if (prior?.digest !== hash) fail("CONFLICT");
          return false;
        }
        if (row.prior) fail("STALE_LEASE");
        if (action !== 2) fail("GAP");
        await q.run("event.record", token, seq, hash);
        await q.run("run.advance", seq, token);
        if (injection) await settlePromptDelivery(q, token, injection);
        await persist(q, row, lease, payloads, end || { retired });
        return true;
      });
    },

    async finish(ref, status, events = [], nativeSessionId, { notStarted = false } = {}) {
      const lease = identity(ref);
      const end = settlement(status, null, nativeSessionId);
      const payloads = drafts(events);
      return locked(lease, false, async (q, row) => {
        if (row.prior === status) return false;
        if (row.prior) fail("STALE_LEASE");
        if (notStarted) {
          const run = await q.one("run.cursor", key(lease));
          if (run.through_seq !== "0" || status === "succeeded") fail("CONFLICT");
        }
        await persist(q, row, lease, payloads, { ...end, confirmed: notStarted === true });
        return true;
      });
    },

    async heartbeat(ref) {
      const lease = identity(ref);
      return locked(lease, true, async q => {
        await q.run("session.heartbeat", ...scope(lease));
        return true;
      });
    },

    async recover({ before, leaseMs, event = { type: "host.interrupted", data: {} } }) {
      if ((before === undefined) === (leaseMs === undefined)) fail();
      if (before !== undefined) number(before);
      else if (!number(leaseMs)) fail();
      const [payload] = drafts([event]);
      return tx(async (q) => {
        // Explicit 'before' remains an administrative cutoff. Automatic sweeps
        // use the writer's TTL, falling back to the caller's only on old or
        // unscoped rows. Freeze the database clock once for both predicates.
        const now = before === undefined ? await q.now() : null;
        const rows = now === null ? await q.all("session.before", before)
          : await q.all("session.expired", now, now - leaseMs);
        const interrupted = JSON.parse(payload);
        const leases = rows.map(active);
        for (const [i, lease] of leases.entries()) {
          interrupted.runId = lease.runId;
          await persist(q, rows[i], lease, [json(interrupted)], { status: "interrupted" });
        }
        return leases;
      });
    },

    async history(ref, { after = 0, limit = 500 } = {}) {
      const ids = scope(ref);
      number(after);
      if (!number(limit) || limit > 10000) fail();
      return tx(async (q) => {
        const row = await q.one("session.read", ...ids);
        const latest = cursor(row);
        const events = await q.events(ids, after, latest, limit);
        return { events, cursor: after + events.length, latest, active: active(row) };
      }, true);
    },

    async sessions(ownerId) {
      id(ownerId);
      return tx(async q => {
        const rows = await q.all("session.list", ownerId);
        return rows.map(({ sessionId, title, ...row }) =>
          ({ sessionId, title, cursor: cursor(row), active: active(row) }));
      }, true);
    },

    async close() {
      if (closed) return;
      closed = true;
      await db.close();
    },
  };
}

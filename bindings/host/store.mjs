// All mutations lock one session before inspecting its lease or writing any
// derived facts. Never perform network I/O inside a store transaction.
import { sqlite, postgres } from "./store-sql.mjs";
import { tools } from "./store-tools.mjs";
import {
  digest,
  fail,
  id,
  identity,
  json,
  key,
  number,
  scope,
} from "./store-values.mjs";

export async function openSqliteStore(filename = ":memory:") {
  return create(await sqlite(filename));
}

export async function openPostgresStore(pool) {
  return create(await postgres(pool));
}

const match = " WHERE owner_id=? AND session_id=?";
const select = "SELECT * FROM ak_host_v1_sessions" + match;
const active = (row) =>
  row?.active_lease ? JSON.parse(row.active_lease) : null;
const cursor = (row) => number(Number(row?.cursor_seq ?? 0));
const terminal = new Set([
  "succeeded",
  "failed",
  "cancelled",
  "canceled",
  "interrupted",
  "timed_out",
  "unknown",
]);

function drafts(events) {
  if (!Array.isArray(events)) fail();
  return events.map((event) => {
    id(event.type);
    return json(event);
  });
}

function checkFact(lease, fact) {
  if (
    fact.executionId !== lease.executionId ||
    fact.epoch !== lease.epoch ||
    fact.sessionId !== lease.sessionId ||
    (fact.scope === "session"
      ? fact.runId !== null
      : fact.runId !== lease.runId)
  )
    fail("STALE_LEASE");
  const seq = fact.runtimeSequence;
  if (
    typeof seq !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(seq) ||
    BigInt(seq) > 18446744073709551615n
  )
    fail();
  return seq;
}

async function append(q, row, events) {
  let next = cursor(row);
  for (const payload of events) {
    await q(
      `INSERT INTO ak_host_v1_events(owner_id,session_id,seq,payload)
             VALUES(?,?,?,?)`,
      row.owner_id,
      row.session_id,
      number(++next),
      payload,
    );
  }
  return next;
}

async function closeRun(q, lease, row, status, events, native = null) {
  const token = key(lease);
  const next = await append(q, row, events);
  await q(
    `UPDATE ak_host_v1_tools SET status='unknown'
           WHERE lease_key=? AND status='pending'`,
    token,
  );
  await q(
    "UPDATE ak_host_v1_runs SET status=? WHERE lease_key=?",
    status,
    token,
  );
  await q(
    `UPDATE ak_host_v1_sessions SET active_lease=NULL, cursor_seq=?,
           touched=?, native_id=?` + match,
    next,
    Date.now(),
    native,
    ...scope(lease),
  );
}

function create(db) {
  let closed = false;
  const tx = async (...args) => {
    if (closed) fail("CLOSED");
    return db.transaction(...args);
  };

  async function lockSession(q, lease, requireActive = true) {
    const [row] = await q(select + db.lock, ...scope(lease));
    if (!row) fail("STALE_LEASE");
    if (row.active_lease !== json(lease)) {
      if (requireActive) fail("STALE_LEASE");
      const [prior] = await q(
        `SELECT status FROM ak_host_v1_runs
                              WHERE lease_key=? AND run_id=?`,
        key(lease),
        lease.runId,
      );
      if (!prior) fail("STALE_LEASE");
      return { ...row, prior: prior.status };
    }
    return row;
  }

  return {
    ...tools(tx, lockSession),
    async begin(request) {
      const lease = identity(request);
      const ids = scope(lease);
      const token = key(lease);
      const requestId = id(request.clientRequestId);
      const { input } = request;
      if (
        !(typeof input === "string"
          ? input.trim()
          : input && typeof input === "object")
      )
        fail();
      const hash = digest(input);
      const title = Array.from(
        String(request.title ?? (typeof input === "string" ? input : ""))
          .replaceAll("\0", "")
          .trim()
          .toWellFormed(),
      )
        .slice(0, 50)
        .join("");
      const events = drafts(request.events ?? []);
      return tx(async (q) => {
        await q(
          `INSERT INTO ak_host_v1_sessions(owner_id,session_id,title,touched)
                 VALUES(?,?,?,?) ON CONFLICT(owner_id,session_id) DO NOTHING`,
          ...ids,
          title,
          Date.now(),
        );
        const [row] = await q(select + db.lock, ...ids);
        const [existing] = await q(
          "SELECT * FROM ak_host_v1_runs" + match + " AND request_id=?",
          ...ids,
          requestId,
        );
        if (existing) {
          if (existing.input_hash !== hash) fail("CONFLICT");
          return {
            created: false,
            nativeSessionId: null,
            status: existing.status,
            lease: {
              ...lease,
              executionId: existing.execution_id,
              runId: existing.run_id,
              epoch: existing.epoch,
            },
          };
        }
        if (row.active_lease) fail("BUSY");
        const [reused] = await q(
          "SELECT 1 FROM ak_host_v1_runs WHERE lease_key=?",
          token,
        );
        if (reused) fail("CONFLICT");
        await q(
          `INSERT INTO ak_host_v1_runs(lease_key,owner_id,session_id,run_id,
                 execution_id,epoch,request_id,input_hash,status)
                 VALUES(?,?,?,?,?,?,?,?,'running')`,
          token,
          ...ids,
          lease.runId,
          lease.executionId,
          lease.epoch,
          requestId,
          hash,
        );
        const next = await append(q, row, events);
        await q(
          `UPDATE ak_host_v1_sessions SET active_lease=?, cursor_seq=?, touched=?` +
            match,
          json(lease),
          next,
          Date.now(),
          ...ids,
        );
        return {
          created: true,
          lease,
          nativeSessionId: row.native_id,
          status: "running",
        };
      });
    },

    async commit(ref, fact, events = [], close) {
      if (close && (fact.type !== "run.closed" || !terminal.has(close.status)))
        fail();
      const native =
        close?.status === "succeeded" && close.nativeSessionId != null
          ? id(close.nativeSessionId, true)
          : null;
      const lease = identity(ref);
      const token = key(lease);
      const seq = checkFact(lease, fact);
      const hash = digest(fact);
      const payloads = drafts(events);
      return tx(async (q) => {
        const row = await lockSession(q, lease, !close);
        const [run] = await q(
          "SELECT through_seq FROM ak_host_v1_runs WHERE lease_key=?",
          token,
        );
        if (BigInt(seq) <= BigInt(run.through_seq)) {
          const [prior] = await q(
            `SELECT digest FROM ak_host_v1_sources
                                 WHERE lease_key=? AND source_seq=?`,
            token,
            seq,
          );
          if (prior?.digest !== hash) fail("CONFLICT");
          return false;
        }
        if (row.prior) fail("STALE_LEASE");
        if (BigInt(seq) !== BigInt(run.through_seq) + 1n) fail("GAP");
        await q(
          "INSERT INTO ak_host_v1_sources(lease_key,source_seq,digest) VALUES(?,?,?)",
          token,
          seq,
          hash,
        );
        await q(
          "UPDATE ak_host_v1_runs SET through_seq=? WHERE lease_key=?",
          seq,
          token,
        );
        // ACK of run.closed must imply a visible terminal event, a released
        // lease and the matching resume binding even if the process dies now.
        if (close) {
          await closeRun(q, lease, row, close.status, payloads, native);
          return true;
        }
        const next = await append(q, row, payloads);
        await q(
          "UPDATE ak_host_v1_sessions SET cursor_seq=?, touched=?" + match,
          next,
          Date.now(),
          ...scope(lease),
        );
        return true;
      });
    },

    async finish(ref, status, events = [], nativeSessionId) {
      const lease = identity(ref);
      if (!terminal.has(status)) fail();
      const native =
        status === "succeeded" && nativeSessionId != null
          ? id(nativeSessionId, true)
          : null;
      const payloads = drafts(events);
      return tx(async (q) => {
        const row = await lockSession(q, lease, false);
        if (row.prior === status) return false;
        if (row.prior) fail("STALE_LEASE");
        await closeRun(q, lease, row, status, payloads, native);
        return true;
      });
    },

    async heartbeat(ref) {
      const lease = identity(ref);
      return tx(async (q) => {
        await lockSession(q, lease);
        await q(
          "UPDATE ak_host_v1_sessions SET touched=?" + match,
          Date.now(),
          ...scope(lease),
        );
        return true;
      });
    },

    async recover({ before, event = { type: "host.interrupted", data: {} } }) {
      number(before);
      const [payload] = drafts([event]);
      return tx(async (q) => {
        const rows = await q(
          `SELECT * FROM ak_host_v1_sessions
          WHERE active_lease IS NOT NULL AND touched < ?
          ORDER BY owner_id,session_id` + db.lock,
          before,
        );
        const leases = [];
        for (const row of rows) {
          const lease = active(row);
          await closeRun(q, lease, row, "interrupted", [
            json({ ...JSON.parse(payload), runId: lease.runId }),
          ]);
          leases.push(lease);
        }
        return leases;
      });
    },

    async history(ref, { after = 0, limit = 500 } = {}) {
      const ids = scope(ref);
      number(after);
      if (!number(limit) || limit > 10000) fail();
      return tx(async (q) => {
        const [row] = await q(select, ...ids);
        const latest = cursor(row);
        if (after > latest) fail("BAD_CURSOR");
        const rows = await q(
          "SELECT seq,payload FROM ak_host_v1_events" +
            match +
            " AND seq>? ORDER BY seq LIMIT ?",
          ...ids,
          after,
          limit,
        );
        let next = after;
        const events = rows.map(({ seq, payload }) => {
          if (Number(seq) !== ++next) fail("GAP");
          return { ...JSON.parse(payload), sequence: next };
        });
        if (next < latest && events.length < limit) fail("GAP");
        return { events, cursor: next, latest, active: active(row) };
      }, true);
    },

    async sessions(ownerId) {
      id(ownerId);
      return tx(async (q) => {
        const rows = await q(
          `SELECT session_id,title,cursor_seq,active_lease
          FROM ak_host_v1_sessions WHERE owner_id=? ORDER BY touched DESC,session_id`,
          ownerId,
        );
        return rows.map((row) => ({
          sessionId: row.session_id,
          title: row.title,
          cursor: cursor(row),
          active: active(row),
        }));
      }, true);
    },

    async close() {
      if (closed) return;
      closed = true;
      await db.close();
    },
  };
}

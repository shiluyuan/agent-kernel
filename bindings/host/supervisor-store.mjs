import { randomUUID } from "node:crypto";
import { digest, fail, id, identity, json, key, scope } from "./store-values.mjs";
import { lookupRun, saveToolOutput } from "./results-data.mjs";
import { tools } from "./store-tools.mjs";

export const supervisorSchema = [
  `CREATE TABLE IF NOT EXISTS ak_host_v1_receipt_queries (
    lease_key TEXT NOT NULL, operation_id TEXT NOT NULL, token TEXT NOT NULL, expires BIGINT NOT NULL,
    PRIMARY KEY(lease_key,operation_id))`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_effects (
    effect TEXT PRIMARY KEY, lease_key TEXT NOT NULL, operation_id TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_metrics (
    lease_key TEXT PRIMARY KEY, snapshot TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ak_host_v1_skill_drafts (
    owner_id TEXT NOT NULL, session_id TEXT NOT NULL, draft_id TEXT NOT NULL,
    author_id TEXT NOT NULL, reviewer_id TEXT, state TEXT NOT NULL,
    revision TEXT NOT NULL, content TEXT NOT NULL,
    PRIMARY KEY(owner_id,session_id,draft_id))`,
];

const draftWhere = " WHERE owner_id=? AND session_id=? AND draft_id=?";
function draft(row) {
  if (!row) fail("NOT_FOUND");
  return {
    draftId: row.draft_id,
    authorId: row.author_id,
    reviewerId: row.reviewer_id,
    state: row.state,
    revision: row.revision,
    content: JSON.parse(row.content),
  };
}
const reservation = " FROM ak_host_v1_receipt_queries WHERE lease_key=? AND operation_id=?";
const toolWhere = " FROM ak_host_v1_tools WHERE lease_key=? AND operation_id=?";
const pair = (t) => [key(t.lease), id(t.operationId, true)];

// Every write follows the existing Host lock order. No permission, registry,
// model or external reconciliation call runs in an open database transaction.
export function createSupervisorStore(tx, lockSession, clock, lock) {
  async function active(q, ticket) {
    const [row] = await q(
      "SELECT token" + reservation + " AND token=? AND expires>" + clock,
      ...pair(ticket),
      ticket.token,
    );
    return !!row;
  }
  return {
    // Optional product business key survives new worker IDs. The original
    // claim alone may execute the effect. A duplicate never replays its payload.
    reserveEffect(ref, call, businessKey) {
      const lease = identity(ref);
      return tx(async (q) => {
        await lockSession(q, lease);
        const [claim] = await q(
          "SELECT request_hash,status" + toolWhere,
          key(lease),
          id(call.operationId, true),
        );
        if (
          !claim ||
          claim.status !== "pending" ||
          claim.request_hash !== digest([call.tool, call.input])
        )
          fail("CONFLICT");
        // A keyless invocation still needs the lease and claim checks above.
        if (businessKey === null) return true;
        const effect = digest([...scope(lease), id(businessKey)]);
        const [row] = await q(
          `INSERT INTO ak_host_v1_effects(effect,lease_key,operation_id)
      VALUES(?,?,?) ON CONFLICT DO NOTHING RETURNING effect`,
          effect,
          key(lease),
          call.operationId,
        );
        return !!row;
      });
    },
    issues(s, runId) {
      return tx(async (q) => {
        const run = await lookupRun(q, s, runId);
        const lease = identity({
          ...s,
          runId,
          executionId: run.execution_id,
          epoch: run.epoch,
        });
        // Expired reservations remain as a retry cursor. Prefer untried writes,
        // then the least recently checked, without blocking on a slow provider.
        const rows = await q(
          `SELECT t.operation_id,t.request_hash FROM ak_host_v1_tools t
      LEFT JOIN ak_host_v1_receipt_queries r ON r.lease_key=t.lease_key AND r.operation_id=t.operation_id
      WHERE t.lease_key=? AND t.status='unknown' AND (r.expires IS NULL OR r.expires<=${clock})
      ORDER BY COALESCE(r.expires,0),t.operation_id LIMIT 8`,
          run.lease_key,
        );
        return rows.map((row) => ({
          lease,
          operationId: row.operation_id,
          requestHash: row.request_hash,
        }));
      }, true);
    },
    remaining(s, runId) {
      return tx(async (q) => {
        const run = await lookupRun(q, s, runId);
        const [row] = await q(
          `SELECT COUNT(*) AS count FROM ak_host_v1_tools
      WHERE lease_key=? AND status='unknown'`,
          run.lease_key,
        );
        return Number(row.count);
      }, true);
    },
    reserve(ticket, ttl) {
      return tx(async (q) => {
        await lockSession(q, ticket.lease, false);
        const params = pair(ticket);
        const [op] = await q("SELECT status,request_hash" + toolWhere, ...params);
        if (op?.status !== "unknown" || op.request_hash !== ticket.requestHash) return null;
        const token = randomUUID();
        const [row] = await q(
          `INSERT INTO ak_host_v1_receipt_queries(lease_key,operation_id,token,expires)
       VALUES(?,?,?,${clock}+?) ON CONFLICT(lease_key,operation_id) DO UPDATE
       SET token=excluded.token,expires=excluded.expires
       WHERE ak_host_v1_receipt_queries.expires<=${clock} RETURNING token`,
          ...params,
          token,
          ttl,
        );
        return row ? { ...ticket, token } : null;
      });
    },
    current: (t) => tx((q) => active(q, t), true),
    async settle(ticket, verified, cooldown = 0) {
      return tx(async (q) => {
        await lockSession(q, ticket.lease, false);
        if (!(await active(q, ticket))) return false;
        const args = pair(ticket);
        let saved = false;
        if (verified) {
          const [op] = await q("SELECT status,request_hash" + toolWhere, ...args);
          if (op?.status === "unknown" && op.request_hash === ticket.requestHash) {
            const raw = json(verified);
            let result = verified;
            if (Buffer.byteLength(raw) > 512 * 1024) {
              result = await saveToolOutput(q, ticket.lease, ticket.operationId, raw);
            }
            // Use the existing compare-and-set in this transaction so expiry,
            // verification and writing the original receipt are indivisible.
            saved = await tools((fn) => fn(q), lockSession).reconcileTool(
              ticket.lease,
              ticket.operationId,
              verified.status,
              result,
            );
          }
        }
        if (!verified)
          await q(
            `UPDATE ak_host_v1_receipt_queries SET expires=${clock}+?,token=''
     WHERE lease_key=? AND operation_id=? AND token=?`,
            cooldown,
            ...args,
            ticket.token,
          );
        else await q("DELETE" + reservation + " AND token=?", ...args, ticket.token);
        return saved;
      });
    },
    recordMetrics(ref, snapshot) {
      const lease = identity(ref);
      return tx(async (q) => {
        const session = await lockSession(q, lease, false);
        const token = key(lease);
        const [run] = await q(
          "SELECT status,through_seq FROM ak_host_v1_runs WHERE lease_key=?",
          token,
        );
        if (
          !run ||
          String(run.through_seq) !== snapshot.through ||
          Boolean(session.prior) !== Boolean(snapshot.outcome)
        )
          return false;
        await q(
          `INSERT INTO ak_host_v1_metrics(lease_key,snapshot) VALUES(?,?)
      ON CONFLICT(lease_key) DO UPDATE SET snapshot=excluded.snapshot`,
          token,
          json(snapshot),
        );
        return true;
      });
    },
    metrics(s, runId) {
      return tx(async (q) => {
        const run = await lookupRun(q, s, runId);
        const [row] = await q(
          "SELECT snapshot FROM ak_host_v1_metrics WHERE lease_key=?",
          run.lease_key,
        );
        const snapshot = row ? JSON.parse(row.snapshot) : null;
        return {
          runId,
          status: run.status,
          snapshot,
          final: !!snapshot?.outcome && run.status !== "running",
        };
      }, true);
    },
    source(s, runId) {
      return tx(async (q) => {
        const run = await lookupRun(q, s, runId);
        const [row] = await q(
          "SELECT question_id,message_id,version FROM ak_host_v1_turns WHERE lease_key=?",
          run.lease_key,
        );
        if (run.status !== "succeeded" || !row?.message_id || !row.version) fail("CONFLICT");
        return {
          runId,
          questionId: row.question_id,
          messageId: row.message_id,
          version: row.version,
        };
      }, true);
    },
    draft(s, draftId) {
      return tx(
        async (q) =>
          draft(
            (
              await q(
                "SELECT * FROM ak_host_v1_skill_drafts" + draftWhere,
                ...scope(s),
                id(draftId),
              )
            )[0],
          ),
        true,
      );
    },
    saveDraft(s, clientRequestId, content) {
      const args = [...scope(s), digest([id(s.actorId), id(clientRequestId)])];
      const revision = digest([...args, content]);
      return tx(async (q) => {
        await q(
          `INSERT INTO ak_host_v1_skill_drafts(owner_id,session_id,draft_id,author_id,state,revision,content)
     VALUES(?,?,?,?,'pending',?,?) ON CONFLICT DO NOTHING`,
          ...args,
          s.actorId,
          revision,
          json(content),
        );
        const row = (
          await q("SELECT * FROM ak_host_v1_skill_drafts" + draftWhere, ...args)
        )[0];
        if (row.revision !== revision) fail("CONFLICT");
        return draft(row);
      });
    },
    review(s, { draftId, revision, approve }) {
      if (typeof approve !== "boolean") fail();
      const state = approve ? "approved" : "rejected";
      const args = [...scope(s), id(draftId)];
      return tx(async (q) => {
        const row = (
          await q("SELECT * FROM ak_host_v1_skill_drafts" + draftWhere + lock, ...args)
        )[0];
        if (!row) fail("NOT_FOUND");
        if (row.author_id === id(s.actorId)) fail("DENIED");
        if (row.revision !== id(revision)) fail("CONFLICT");
        if (row.state !== "pending") {
          if (row.reviewer_id !== s.actorId || row.state !== state) fail("CONFLICT");
          return draft(row);
        }
        await q(
          "UPDATE ak_host_v1_skill_drafts SET state=?,reviewer_id=?" + draftWhere,
          state,
          s.actorId,
          ...args,
        );
        return draft({ ...row, state, reviewer_id: s.actorId });
      });
    },
  };
}

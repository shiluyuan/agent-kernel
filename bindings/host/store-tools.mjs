import { validToolReply, toolReplyStatuses } from "./contracts.generated.mjs";
import { digest, fail, id, identity, json, key } from "./store-values.mjs";
import { saveToolOutput } from "./results-data.mjs";

function receipt(row) {
  return row.result === null
    ? { status: row.status }
    : { status: row.status, result: JSON.parse(row.result) };
}

const select = "SELECT * FROM ak_host_v1_tools WHERE lease_key=? AND operation_id=?";

export function tools(tx, lockSession) {
  // The session lock is acquired before checking or changing a receipt. The
  // caller runs its tool *after* claimTool has committed and released the lock.
  async function record(ref, operationId, status, result, reconcile) {
    const lease = identity(ref);
    const op = [key(lease), id(operationId, true)];
    if (
      !toolReplyStatuses.includes(status) ||
      (reconcile && status === "unknown")
    )
      fail();
    const encoded = result === undefined ? null : json(result);
    return tx(async (q) => {
      await lockSession(q, lease, !reconcile);
      const [row] = await q(select, ...op);
      if (!row) fail("NOT_FOUND");
      if (row.status === status && row.result === encoded) return false;
      if (row.status !== (reconcile ? "unknown" : "pending")) fail("CONFLICT");
      await q(
        `UPDATE ak_host_v1_tools SET status=?, result=?
               WHERE lease_key=? AND operation_id=?`,
        status,
        encoded,
        ...op,
      );
      return true;
    });
  }

  return {
    async claimTool(ref, call) {
      const lease = identity(ref);
      const op = [key(lease), id(call.operationId, true)];
      if (
        (call.executionId !== undefined && call.executionId !== lease.executionId) ||
        (call.epoch !== undefined && call.epoch !== lease.epoch)
      )
        fail("STALE_LEASE");
      const hash = digest([id(call.tool, true), call.input]);
      return tx(async (q) => {
        await lockSession(q, lease);
        const [row] = await q(select, ...op);
        if (row) {
          if (row.request_hash !== hash) fail("CONFLICT");
          return { claimed: false, ...receipt(row) };
        }
        await q(
          `INSERT INTO ak_host_v1_tools(lease_key,operation_id,request_hash,status)
                 VALUES(?,?,?,'pending')`,
          ...op,
          hash,
        );
        return { claimed: true, status: "pending" };
      });
    },
    settleTool: (lease, op, status, result) => record(lease, op, status, result, false),
    async settleLargeTool(ref, operationId, body) {
      const lease = identity(ref);
      const op = [key(lease), id(operationId, true)];
      if (typeof body !== "string") fail();
      const reply = JSON.parse(body);
      if (!validToolReply(reply) || reply.status !== "succeeded") fail();
      return tx(async (q) => {
        await lockSession(q, lease);
        const [row] = await q(select, ...op);
        if (!row) fail("NOT_FOUND");
        if (row.status !== "pending") fail("CONFLICT");
        const result = await saveToolOutput(q, lease, operationId, body);
        await q(
          `UPDATE ak_host_v1_tools SET status=?, result=?
                 WHERE lease_key=? AND operation_id=?`,
          result.status, json(result), ...op,
        );
        return result;
      });
    },
    reconcileTool: (lease, op, status, result) => record(lease, op, status, result, true),
    async toolReceipt(ref, operationId) {
      const lease = identity(ref);
      const op = id(operationId, true);
      return tx(async (q) => {
        const [row] = await q(
          `SELECT t.status,t.result FROM ak_host_v1_tools t
           JOIN ak_host_v1_runs r ON r.lease_key=t.lease_key
           WHERE t.lease_key=? AND r.run_id=? AND t.operation_id=?`,
          key(lease),
          lease.runId,
          op,
        );
        return row ? receipt(row) : null;
      }, true);
    },
  };
}

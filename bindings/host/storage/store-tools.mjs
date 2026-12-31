import { validToolReply, toolReplyStatuses } from "../contracts.generated.mjs";
import { digest, fail, id, identity, json, key } from "./store-values.mjs";
import { toolAdmission, settleReceipt } from "../tool-policy.mjs";
import { saveToolOutput } from "../results-data.mjs";
function receipt({ status, result }) {
    return result === null ? { status } : { status, result: JSON.parse(result) };
}
// The executor and supervisor hold the same session lock. Check the
// transition before creating any private file in the receipt transaction.
export async function settleLocked(q, lease, operationId, status, body, reconcile, large) {
    if (!toolReplyStatuses.includes(status) || (reconcile && status === "unknown"))
        fail();
    const op = [key(lease), id(operationId, true)];
    const row = await q.required("tool.read", ...op);
    const duplicate = !large && row.status === status && row.result === body;
    const action = settleReceipt(row, reconcile, duplicate);
    if (action < 0)
        fail("CONFLICT");
    if (action === 0)
        return false;
    const file = large ? await saveToolOutput(q, lease, operationId, body) : null;
    await q.run("tool.settle", status, file ? json(file) : body, ...op);
    return file ?? true;
}
export function tools(tx, locked) {
    async function record(ref, operationId, status, result, reconcile, large = false) {
        const lease = identity(ref);
        const body = large ? result : result === undefined ? null : json(result);
        return locked(lease, !reconcile, q => settleLocked(q, lease, operationId, status, body, reconcile, large));
    }
    return {
        async claimTool(ref, call) {
            const lease = identity(ref);
            const op = [key(lease), id(call.operationId, true)];
            for (const field of ["executionId", "epoch"])
                if (call[field] !== undefined && call[field] !== lease[field])
                    fail("STALE_LEASE");
            const hash = digest([id(call.tool, true), call.input]);
            return locked(lease, true, async (q) => {
                const row = await q.one("tool.read", ...op);
                const action = toolAdmission(row, row?.request_hash === hash, false, row?.result != null);
                if (action === "conflict")
                    fail("CONFLICT");
                if (action !== "dispatch")
                    return { claimed: false, ...receipt(row) };
                await q.run("tool.claim", ...op, hash);
                return { claimed: true, status: "pending" };
            });
        },
        settleTool: (lease, op, status, result) => record(lease, op, status, result, false),
        async settleLargeTool(ref, op, body) {
            if (typeof body !== "string")
                fail();
            const reply = JSON.parse(body);
            if (!validToolReply(reply) || reply.status !== "succeeded")
                fail();
            return record(ref, op, reply.status, body, false, true);
        },
        reconcileTool: (lease, op, status, result) => record(lease, op, status, result, true),
        async toolReceipt(ref, operationId) {
            const lease = identity(ref);
            const op = id(operationId, true);
            return tx(async (q) => {
                const row = await q.one("tool.receipt", key(lease), lease.runId, op);
                return row ? receipt(row) : null;
            }, true);
        },
    };
}
//# sourceMappingURL=store-tools.mjs.map
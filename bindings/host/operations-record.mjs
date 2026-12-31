import { fail, id, scope } from "./storage/store-values.mjs";
export const args = (s, r) => [...scope(s), id(s.actorId), id(r.clientRequestId)];
export const find = (q, s, r) => q.one("op.find", ...args(s, r));
export function read(row, signature) {
    if (!row)
        return null;
    if (signature && row.signature !== signature)
        fail("CONFLICT");
    const receipt = JSON.parse(row.receipt);
    // Older durable-only requests had no lease and used submitted for both
    // deferred and uncertain handoffs. Preserve their public receipt on upgrade.
    const deferred = row.kind === "injection" &&
        (row.state === "deferred" || (row.state === "submitted" && receipt.state === "unconfirmed"));
    return { ...receipt, state: deferred ? receipt.state : row.state };
}
export function inboxItem(row, context, body = row.body && JSON.parse(row.body)) {
    const receipt = read(row);
    const { runId } = context;
    if (runId && (body?.runId !== runId || receipt.runId !== runId))
        fail("CONFLICT");
    const input = runId ? body : body?.input;
    return {
        ...context, clientRequestId: receipt.clientRequestId, receipt,
        text: typeof input?.text === "string" ? input.text : "", createdAt: Number(row.created),
    };
}
//# sourceMappingURL=operations-record.mjs.map
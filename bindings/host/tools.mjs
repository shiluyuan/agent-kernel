import { validToolReply, toolReplyStatuses } from "./contracts.generated.mjs";
import { interruptible } from "./receipt-policy.mjs";
import { toolPayload } from "./results-data.mjs";
// A lost response is not proof that a side effect failed. Keep the original
// operation for reconciliation instead of assigning a second operation ID.
const unknown = () => ({
    status: "unknown",
    error: "Verify the operation receipt before retrying",
});
const denied = () => ({ status: "denied", error: "Tool unavailable" });
export function createToolHandler(store, lease, invoke) {
    // The caller can reuse or mutate its objects while the database is locked.
    // Keep the same identity and input across claim, dispatch and settlement.
    lease = Object.freeze({ ...lease });
    return async (request, signal) => {
        const call = Object.freeze(structuredClone(request));
        if (!invoke ||
            signal.aborted ||
            call.executionId !== lease.executionId ||
            call.epoch !== lease.epoch ||
            !call.operationId)
            return denied();
        const receipt = await store.claimTool(lease, call);
        if (!receipt.claimed) {
            if (receipt.status === "pending" || receipt.status === "unknown")
                return unknown();
            return validToolReply(receipt.result) && receipt.result.status === receipt.status
                ? receipt.result
                : unknown();
        }
        // A signal before dispatch denies the request. Once dispatched, only
        // a validated reply can establish the disposition of an external write.
        let payload;
        if (signal.aborted)
            payload = { result: denied() };
        else {
            try {
                const reply = await interruptible(signal, () => invoke(call, signal, lease));
                if (toolReplyStatuses.includes(reply?.status)) {
                    const body = JSON.stringify(reply);
                    const copy = JSON.parse(body);
                    if (!signal.aborted && validToolReply(copy) && copy.status === reply.status)
                        payload = toolPayload(copy, body, store.settleLargeTool);
                }
            }
            catch {
                payload = undefined;
            }
        }
        if (payload?.large)
            return store.settleLargeTool(lease, call.operationId, payload.body);
        const result = payload?.result ?? unknown();
        const saved = await store.settleTool(lease, call.operationId, result.status, result);
        return saved ? result : unknown();
    };
}
//# sourceMappingURL=tools.mjs.map
import { validToolReply, toolReplyStatuses } from "./contracts.generated.mjs";
import { unavailable } from "./results-data.mjs";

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
    if (
      !invoke ||
      signal.aborted ||
      call.executionId !== lease.executionId ||
      call.epoch !== lease.epoch ||
      !call.operationId
    )
      return denied();
    const receipt = await store.claimTool(lease, call);
    if (!receipt.claimed) {
      if (receipt.status === "pending" || receipt.status === "unknown")
        return unknown();
      return validToolReply(receipt.result) && receipt.result.status === receipt.status
        ? receipt.result
        : unknown();
    }
    let onAbort;
    let result, large;
    try {
      if (signal.aborted) result = denied();
      else {
        const cancelled = new Promise((resolve) => {
          onAbort = () => resolve(unknown());
          signal.addEventListener("abort", onAbort, { once: true });
        });
        const returned = await Promise.race([
          invoke(call, signal, lease),
          cancelled,
        ]);
        // An explicit cancellation receipt is authoritative. A signal alone
        // cannot prove that an external effect was cancelled before commit.
        if (signal.aborted || !toolReplyStatuses.includes(returned?.status))
          result = unknown();
        else {
          // Persist the same JSON value the Kernel receives, never a mutable
          // object or an oversized result that cannot cross the RPC boundary.
          const json = JSON.stringify(returned);
          const copy = JSON.parse(json);
          if (!validToolReply(copy) || copy.status !== returned.status) result = unknown();
          else if (Buffer.byteLength(json) <= 512 * 1024) result = copy;
          else {
            result = unavailable(copy.status);
            if (copy.status === "succeeded" && store.settleLargeTool)
              large = json;
          }
        }
      }
    } catch {
      result = unknown();
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
    if (large) return store.settleLargeTool(lease, call.operationId, large);
    const saved = await store.settleTool(
      lease,
      call.operationId,
      result.status,
      result,
    );
    return saved ? result : unknown();
  };
}

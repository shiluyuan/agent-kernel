// Read-only lookup outside the SQLite write transaction. An unknown verdict
// must never trigger a second POST, even if several tabs are reconnecting.
export function receiptReconciler({
  lookupReceipt,
  transaction,
  current,
  permit,
  copy,
  id,
  check,
  conflict,
  commit,
}) {
  return async function reconcile(scope, run, options = {}) {
    const s = copy(scope),
      runId = id(run),
      { toolCallId, signal } = options;
    check(typeof lookupReceipt === "function", "Missing receipt lookup");
    signal?.throwIfAborted();
    const ticket = transaction(s, "reconcile", (k, h) => {
      const r = current(k, h, runId);
      if (toolCallId === undefined) {
        if (!r.next) throw new conflict("No reserved continuation");
        permit(s, "continue");
        return { kind: "continuation", runId, nextRunId: r.next.runId };
      }
      const job = r.jobs.find(
        (j) => j.kind === "tool" && j.id === id(toolCallId),
      );
      check(job, "Unknown tool");
      permit(s, "present", job);
      permit(s, "reconcile", job);
      if (job.answer) return null;
      if (!job.claim || r.next) throw new conflict("No claimed action");
      return {
        kind: "tool",
        runId,
        toolCallId,
        name: job.name,
        claim: job.claim,
      };
    });
    if (ticket === null) return "settled";
    const receipt = await lookupReceipt(copy(s), copy(ticket), signal);
    signal?.throwIfAborted();
    permit(s, "reconcile");
    if (receipt == null) return "unknown";
    const result = copy(receipt);
    if (ticket.kind === "tool") {
      check(
        result.kind === "tool" &&
          ticket.claim === result.claim &&
          ticket.toolCallId === result.id &&
          ["resolved", "failed"].includes(result.status),
        "Mismatched tool receipt",
      );
    } else {
      permit(s, "continue");
      check(
        result.kind === "continuation" &&
          result.turn?.events?.[0]?.runId === ticket.nextRunId,
        "Mismatched continuation receipt",
      );
    }
    commit(s, runId, result);
    return "settled";
  };
}

import { decide } from "./rust-policy.mjs";
import { digest, fail, json } from "./storage/store-values.mjs";
import { lookupWithDeadline, matchesReceipt, receiptPolicy } from "./receipt-policy.mjs";
// All downstream identifiers are derived from trusted persisted operations.
// The browser only chooses a run. It cannot submit an outcome or a tool ID.
export function recovery({ store, lookupReceipt, retry, allowTool, effectKey }, guard, notify) {
    const policy = receiptPolicy(retry);
    const lookup = store.supervisor;
    const denied = () => ({ status: "denied", error: "Operation unavailable" });
    const effect = (ticket) => digest([
        ticket.lease.ownerId,
        ticket.lease.sessionId,
        ticket.lease.runId,
        ticket.lease.executionId,
        ticket.lease.epoch,
        ticket.operationId,
        ticket.requestHash,
    ]);
    async function verify(s, input, issue) {
        await guard(s, "reconcileRun", input);
        const ticket = await lookup.reserve(issue, policy.leaseMs);
        if (!ticket)
            return false;
        const ref = { ...issue, receiptKey: effect(ticket) };
        let released = false, until = 0;
        try {
            const { receipt } = await lookupWithDeadline({
                notify,
                policy,
                rememberCooldown: (value) => {
                    until = value;
                },
                async lookup(signal) {
                    if (!(await lookup.current(ticket)))
                        return null;
                    await guard(s, "reconcileRun", input);
                    signal.throwIfAborted();
                    return lookupReceipt({ ...s }, structuredClone(ref), signal);
                },
            });
            if (receipt == null)
                return false;
            const status = receipt.status;
            if (!matchesReceipt("supervisor", receipt.receiptKey === ref.receiptKey, status)) {
                notify("receipt_mismatch");
                return false;
            }
            const result = { status };
            if (receipt.output !== undefined)
                result.output = structuredClone(receipt.output);
            json(result);
            await guard(s, "reconcileRun", input);
            const resolved = await lookup.settle(ticket, result);
            released = true;
            return resolved;
        }
        finally {
            if (!released)
                await lookup.settle(ticket, null, Math.max(until - Date.now(), 0));
        }
    }
    return {
        async reconcileRun(s, input) {
            if (!lookupReceipt)
                fail("UNSUPPORTED");
            const work = await lookup.issues(s, input.runId);
            let resolved = 0;
            // Bound one call even when a worker recorded many unknown effects.
            const tasks = await Promise.allSettled(Array.from({ length: decide("recovery", "workers", { count: work.length }) }, async () => {
                while (work.length) {
                    const issue = work.shift();
                    if (await verify(s, input, issue))
                        resolved++;
                }
            }));
            const failure = tasks.find((task) => task.status === "rejected");
            if (failure)
                throw failure.reason;
            await guard(s, "reconcileRun", input);
            const remaining = await lookup.remaining(s, input.runId);
            return { runId: input.runId, resolved, remaining };
        },
        protectTool(invoke) {
            return async (call, signal, lease) => {
                const safe = async () => !signal.aborted &&
                    (!allowTool || (await allowTool(structuredClone(call), { ...lease })) === true);
                if (!(await safe()) || signal.aborted)
                    return denied();
                let businessKey = null;
                if (effectKey) {
                    businessKey = await effectKey(structuredClone(call), { ...lease });
                    if (!(await safe()) || signal.aborted)
                        return denied();
                }
                // The lease can be recovered while either policy callback is awaiting
                // I/O. Recheck the original pending claim after the last callback.
                if (!(await lookup.reserveEffect(lease, call, businessKey)))
                    return denied();
                if (signal.aborted)
                    return denied();
                const ticket = {
                    lease,
                    operationId: call.operationId,
                    requestHash: digest([call.tool, call.input]),
                };
                return invoke(call, signal, lease, effect(ticket));
            };
        },
    };
}
//# sourceMappingURL=supervisor-recovery.mjs.map
import { randomUUID } from "node:crypto";
import { decide } from "./rust-policy.mjs";
import { setTimeout as sleep } from "node:timers/promises";
import { lookupWithDeadline, matchesReceipt } from "./receipt-policy.mjs";
// The reservation is shared by all processes opening this SQLite store.
// Only an encrypted record contains tool identifiers. No SQLite transaction
// is held during a network request, backoff or follower wait.
export function receiptReconciler({ lookupReceipt, policy, now, warn, transaction, authorization, copy, id, check, commit, read, write, remove, cleanup, dispatchSignal, }) {
    const active = new Set();
    const notify = (code) => {
        try {
            Promise.resolve(warn(code)).catch(() => { });
        }
        catch { }
    };
    function unknown() {
        notify("receipt_unknown");
        return "unknown";
    }
    function verify(ticket, result) {
        const tool = ticket.kind === "tool";
        const matches = result.kind === ticket.kind && (tool
            ? ticket.toolCallId === result.id
            : result.turn?.events?.[0]?.runId === ticket.nextRunId);
        const valid = matchesReceipt(ticket.kind, matches, tool && result.status, tool && ticket.claim === result.claim);
        check(valid, tool ? "Mismatched tool receipt" : "Mismatched continuation receipt");
    }
    async function reconcile(scope, run, options = {}) {
        const signal = dispatchSignal(options.signal);
        const s = copy(scope), runId = id(run), { toolCallId } = options;
        check(typeof lookupReceipt === "function", "Missing receipt lookup");
        const name = "receipt:" + runId, item = toolCallId ?? null;
        const token = randomUUID(), expires = now() + policy.leaseMs;
        // One locked read serves initial reservation, follower polling and
        // settlement. A follower can observe the winner but never take over.
        let ticket, role;
        function inspect(k) {
            const entries = read(k, name) ?? [];
            const lease = entries.find(e => e.item === item);
            const others = entries.filter(e => e.item !== item && e.until > now());
            return { lease, others };
        }
        const visit = result => transaction(s, "reconcile", (k, head) => {
            const currentTicket = authorization(s, k, head, runId, toolCallId, ticket);
            const { lease, others } = inspect(k);
            const action = decide("recovery", "visit", {
                role, pending: !!currentTicket, active: lease?.until > now(),
                token: !!lease?.token, owns: lease?.token === token, result: !!result,
            });
            if (!role) {
                ticket = currentTicket;
                if (action === "leader")
                    write(k, name, [...others, { item, token, until: expires }]);
            }
            if (action !== "commit")
                return action;
            commit(s, runId, result);
            return "settled";
        });
        role = visit();
        if (role === "settled")
            return role;
        if (role === "cooldown")
            return "unknown";
        if (role === "wait") {
            const end = performance.now() + policy.leaseMs;
            let delay;
            while (performance.now() < end) {
                delay = decide("recovery", "poll", { delay });
                await sleep(delay, undefined, { signal });
                signal.throwIfAborted();
                const status = visit();
                if (status !== "wait")
                    return status;
            }
            return "unknown";
        }
        let cooldown = 0;
        function release() {
            if (!active.delete(release))
                return;
            transaction(s, cleanup, (k) => {
                const { lease, others } = inspect(k);
                if (lease?.token !== token)
                    return;
                if (cooldown > now())
                    others.push({ item, until: cooldown });
                if (others.length)
                    write(k, name, others);
                else
                    remove(k, name);
            });
        }
        active.add(release);
        try {
            const { ownerId, agentId, threadId, provider } = s;
            const result = await lookupWithDeadline({
                signal,
                notify,
                expires,
                policy,
                now,
                rememberCooldown: (until) => {
                    cooldown = until;
                },
                lookup: (stop) => lookupReceipt({ ownerId, agentId, threadId, provider }, copy(ticket), stop),
                checkLease: () => visit() === "leader",
            });
            signal.throwIfAborted();
            if (result.receipt == null)
                return visit() === "settled" ? "settled" : unknown();
            let receipt;
            try {
                receipt = copy(result.receipt);
            }
            catch {
                throw new TypeError("Invalid receipt");
            }
            verify(ticket, receipt);
            return visit(receipt);
        }
        finally {
            release();
        }
    }
    return {
        reconcile,
        unknown,
        close() {
            for (const release of active)
                release();
        },
    };
}
//# sourceMappingURL=receipt-lookup.mjs.map
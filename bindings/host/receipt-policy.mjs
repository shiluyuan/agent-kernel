import { setTimeout as sleep } from "node:timers/promises";
import { decide } from "./rust-policy.mjs";
export function receiptPolicy(options = {}) {
    const fields = {};
    for (const name of ["timeoutMs", "maxAttempts", "backoffMs"]) {
        const value = options[name];
        if (value != null)
            fields[name] = Number.isSafeInteger(value) ? value : false;
    }
    const policy = decide("recovery", "policy", fields);
    if (!policy)
        throw TypeError("Invalid receipt policy");
    return policy;
}
// Verify correlated receipts using only identity comparisons and protocol
// tags, never pass an arbitrary provider status string or tool output.
export function matchesReceipt(kind, matches, status, claim = false) {
    const tag = typeof status === "string" && /^[a-z]{1,16}$/.test(status) ? status : null;
    return decide("recovery", "verify", { kind, matches, claim, status: tag });
}
export async function interruptible(signal, invoke) {
    signal.throwIfAborted();
    let abort;
    const cancelled = new Promise((_, reject) => {
        abort = () => reject(new DOMException("Operation aborted", "AbortError"));
        signal.addEventListener("abort", abort, { once: true });
    });
    try {
        // A synchronous throw after abort must still enter the same race.
        // Promise.try is not available in the Node versions supported by the
        // packaged host. Resolve the callback in a microtask so synchronous throws
        // enter the same cancellation race as asynchronous failures.
        const value = await Promise.race([
            cancelled,
            Promise.resolve().then(() => invoke(signal)),
        ]);
        signal.throwIfAborted();
        return value;
    }
    finally {
        signal.removeEventListener("abort", abort);
    }
}
// Only status and parsed Retry-After cross the boundary. Preserve the
// distinction between an absent HTTP status and an invalid status value.
export function failureFacts(error) {
    const code = error?.status;
    const status = code == null ? null : Number.isSafeInteger(code) ? code : false;
    const raw = error?.retryAfter;
    if (typeof raw !== "string" && typeof raw !== "number")
        return { status };
    const value = String(raw).trim();
    return /^\d+$/.test(value)
        ? { status, seconds: Number(value) }
        : { status, date: Date.parse(value) };
}
// Only the read-only callback can be retried. Never return a transport
// exception, URL, provider payload or original AbortSignal reason to a client.
export async function lookupWithDeadline({ lookup, notify, policy, rememberCooldown, signal = new AbortController().signal, checkLease, now = Date.now, expires = now() + policy.leaseMs, }) {
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
        signal.throwIfAborted();
        if (checkLease && !checkLease())
            return {};
        const controller = new AbortController();
        const stop = AbortSignal.any([signal, controller.signal]);
        const timer = setTimeout(() => controller.abort(), policy.timeoutMs);
        let plan;
        try {
            return { receipt: await interruptible(stop, lookup) };
        }
        catch (error) {
            signal.throwIfAborted();
            plan = decide("recovery", "retry", {
                ...failureFacts(error), timeout: controller.signal.aborted,
                aborted: error?.name === "AbortError", now: now(), expires, attempt, policy,
            });
        }
        finally {
            clearTimeout(timer);
        }
        // Persist the provider cooldown even if the subscriber cancels a wait.
        rememberCooldown(plan.cooldown);
        notify(plan.warning);
        if (!plan.delay)
            return {};
        await sleep(plan.delay, undefined, { signal });
        if (plan.cooldown > now())
            return {};
    }
}
//# sourceMappingURL=receipt-policy.mjs.map
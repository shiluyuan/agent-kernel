import { decide, newPolicy, policy } from "./rust-policy.mjs";
// Values follow Failure in src/policy/provider.rs. Only bounded error
// hints enter the local classifier. Never serialize the entire provider response.
const codes = [null, "INVALID_REQUEST", "AUTH", "QUOTA", "UNKNOWN_MODEL",
    "CONTEXT_WINDOW_EXCEEDED", "RATE_LIMIT", "UNCLASSIFIED_LIMIT", "TIMEOUT", "SERVER", "TRANSPORT"];
export function classifyProviderFailure(status, body) {
    if (!Number.isInteger(status) || status < 0 || status > 599)
        status = 600;
    const fixed = policy("provider").provider_fixed(status);
    if (fixed)
        return codes[fixed];
    const e = body?.response?.error ?? body?.error ?? body;
    const hint = (value) => typeof value === "string" ? value.slice(0, 2048).toWellFormed() : undefined;
    return decide("provider", "failure", {
        status,
        body: typeof e === "string" ? hint(e) :
            { code: hint(e?.code), type: hint(e?.type), message: hint(e?.message) },
    });
}
function retryAfterMs(header, now) {
    if (typeof header !== "string" || header.length > 128)
        return 0;
    const ms = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - now;
    return Number.isFinite(ms) ? ms : 0;
}
// Each route has isolated Rust state. Only the caller may dispatch or retry.
export function createProviderCircuit({ now = Date.now } = {}) {
    const api = newPolicy("provider");
    function snapshot() {
        const metric = api.provider_metric;
        const until = metric(0), mean = metric(7);
        return {
            state: !until ? "closed" : until > now() ? "open" : "half-open",
            retryAt: until ? new Date(until).toISOString() : null,
            lastFailure: codes[metric(1)], consecutiveFailures: metric(2),
            inFlight: metric(3), completed: metric(4), failed: metric(5), blocked: metric(6),
            meanMs: mean < 0 ? null : mean,
        };
    }
    function admit() {
        const permit = api.provider_admit(now());
        if (permit < 0)
            return { allowed: false, failure: codes[-permit] };
        let settled = false;
        function finish(outcome, retryAfter) {
            if (settled)
                return;
            const time = outcome === "cancelled" ? 0 : now();
            settled = true;
            const code = outcome === "cancelled" ? -1 : outcome === "completed" ? 0 :
                Math.max(1, codes.indexOf(outcome));
            api.provider_finish(permit, time, code, retryAfterMs(retryAfter, time));
        }
        return { allowed: true, finish };
    }
    return { admit, snapshot };
}
//# sourceMappingURL=provider.mjs.map
import { newPolicy, policy } from "./rust-policy.mjs";

// Values follow Failure in src/policy/provider.rs. Never pass raw provider
// messages or credentials across the policy boundary.
const codes = [null, "INVALID_REQUEST", "AUTH", "QUOTA", "UNKNOWN_MODEL",
  "CONTEXT_WINDOW_EXCEEDED", "RATE_LIMIT", "UNCLASSIFIED_LIMIT", "TIMEOUT", "SERVER", "TRANSPORT"];

export function classifyProviderFailure(status, body) {
  if (!Number.isInteger(status) || status < 0 || status > 599) status = 600;
  const fixed = policy("provider").provider_fixed(status);
  if (fixed) return codes[fixed];
  const e = body?.response?.error ?? body?.error ?? body;
  const hint = [
    e?.code,
    e?.type,
    e?.message,
    typeof e === "string" ? e : undefined,
  ]
    .filter((s) => typeof s === "string")
    .map((s) => s.slice(0, 2048).toLowerCase().replace(/[_-]+/gu, " "))
    .join(" ");
  return codes[policy("provider").provider_classify(
    status,
    /insufficient (?:quota|balance|credits?|funds)|(?:quota|credit|balance|budget|billing hard limit) (?:exceeded|exhausted|depleted|insufficient|too low|reached)|exceed(?:ed)? (?:your )?(?:current )?quota|out of credits|payment required|(?:余额|额度|配额)(?:不足|用尽|耗尽|已用完)|欠费/.test(hint),
    /invalid api key|authentication error|permission denied|permission error|unauthorized|access denied/.test(hint),
    /context (?:length|window) exceeded/.test(hint),
    /model not found|unknown model/.test(hint),
    /rate limit|too many requests|requests per minute|tokens per minute|限流|请求过于频繁/.test(hint),
    /overloaded error|server error/.test(hint),
  )];
}

function retryAfterMs(header, now) {
  if (typeof header !== "string" || header.length > 128) return 0;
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
    if (permit < 0) return { allowed: false, failure: codes[-permit] };
    let settled = false;
    function finish(outcome, retryAfter) {
      if (settled) return;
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

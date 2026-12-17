// Host-side helpers. The worker never sees the provider's credentials or
// diagnostic payload. Only these stable failure codes may cross that boundary.
export function classifyProviderFailure(status, body) {
  if (status === 401 || status === 403) return "AUTH";
  if (status === 402) return "QUOTA";
  if (status === 404) return "UNKNOWN_MODEL";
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
  // More restrictive diagnoses win when a gateway wraps one error in another.
  if (
    /insufficient (?:quota|balance|credits?|funds)|(?:quota|credit|balance|budget|billing hard limit) (?:exceeded|exhausted|depleted|insufficient|too low|reached)|exceed(?:ed)? (?:your )?(?:current )?quota|out of credits|payment required|(?:余额|额度|配额)(?:不足|用尽|耗尽|已用完)|欠费/.test(
      hint,
    )
  )
    return "QUOTA";
  if (
    /invalid api key|authentication error|permission denied|permission error|unauthorized|access denied/.test(
      hint,
    )
  )
    return "AUTH";
  if (/context (?:length|window) exceeded/.test(hint))
    return "CONTEXT_WINDOW_EXCEEDED";
  if (/model not found|unknown model/.test(hint)) return "UNKNOWN_MODEL";
  if (status === 429 || status === 0) {
    if (
      /rate limit|too many requests|requests per minute|tokens per minute|限流|请求过于频繁/.test(
        hint,
      )
    )
      return "RATE_LIMIT";
    // A bare HTTP 429 cannot distinguish throttling from exhausted credits.
    if (status === 429) return "UNCLASSIFIED_LIMIT";
  }
  if (status === 408 || status === 504) return "TIMEOUT";
  if (
    [500, 502, 503, 529].includes(status) ||
    (status === 0 && /overloaded error|server error/.test(hint))
  )
    return "SERVER";
  return "INVALID_REQUEST";
}

const temporary = new Set(["TIMEOUT", "TRANSPORT", "SERVER"]);
const hard = new Set(["AUTH", "QUOTA", "UNCLASSIFIED_LIMIT"]);
const recognized = new Set([
  ...temporary,
  ...hard,
  "RATE_LIMIT",
  "UNKNOWN_MODEL",
  "CONTEXT_WINDOW_EXCEEDED",
  "INVALID_REQUEST",
]);

function retryAfterMs(header, now) {
  if (typeof header !== "string" || header.length > 128) return 0;
  const ms = /^\d+$/.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - now;
  return Number.isFinite(ms) ? Math.max(0, Math.min(300000, ms)) : 0;
}

// One circuit per configured route. Admission is synchronous, before billing.
// No timer, probe, retry or upstream side effect is triggered by snapshot().
export function createProviderCircuit({ now = Date.now } = {}) {
  let inFlight = 0,
    completed = 0,
    failed = 0,
    blocked = 0,
    elapsed = 0,
    consecutiveFailures = 0;
  let epoch = 0,
    until = 0,
    opens = 0,
    probing = false,
    lastFailure = null;
  function snapshot() {
    return {
      state: !until ? "closed" : until > now() ? "open" : "half-open",
      retryAt: until ? new Date(until).toISOString() : null,
      lastFailure,
      consecutiveFailures,
      inFlight,
      completed,
      failed,
      blocked,
      meanMs:
        completed + failed ? Math.round(elapsed / (completed + failed)) : null,
    };
  }
  function admit() {
    const start = now();
    if (until > start || probing) {
      blocked++;
      return { allowed: false, failure: lastFailure };
    }
    const version = epoch;
    const probe = (probing = !!until);
    inFlight++;
    let settled = false;
    function finish(outcome, retryAfter) {
      if (settled) return;
      settled = true;
      inFlight--;
      if (probe) probing = false;
      if (outcome === "cancelled") return;
      const time = now();
      elapsed += Math.max(0, time - start);
      if (outcome === "completed") completed++;
      else failed++;
      // An old success must not close a newer circuit. A hard denial
      // still takes precedence over a temporary outage from another call.
      const code = recognized.has(outcome) ? outcome : "INVALID_REQUEST";
      if (version !== epoch && !(hard.has(code) && !hard.has(lastFailure)))
        return;
      if (outcome === "completed") {
        consecutiveFailures = until = opens = 0;
        lastFailure = null;
        return;
      }
      consecutiveFailures =
        lastFailure === code ||
        (temporary.has(lastFailure) && temporary.has(code))
          ? consecutiveFailures + 1
          : 1;
      lastFailure = code;
      const wait = retryAfterMs(retryAfter, time);
      if (
        hard.has(code) ||
        code === "RATE_LIMIT" ||
        (temporary.has(code) && (probe || wait || consecutiveFailures >= 3))
      ) {
        const base = hard.has(code) ? 60000 : 2000;
        until = Math.max(
          until,
          time +
            Math.max(wait, Math.min(120000, base * 2 ** Math.min(opens, 6))),
        );
        opens++;
        epoch++;
      } else if (probe) {
        // A user-specific request error is not evidence of a service outage.
        until = opens = 0;
      }
    }
    return { allowed: true, finish };
  }
  return { admit, snapshot };
}

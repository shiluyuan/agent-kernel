import { setTimeout as sleep } from "node:timers/promises";
import { decide } from "./rust-policy.mjs";

export function receiptPolicy(options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxAttempts = options.maxAttempts ?? 2;
  const backoffMs = options.backoffMs ?? 200;
  if (![timeoutMs, maxAttempts, backoffMs].every(Number.isSafeInteger))
    throw TypeError("Invalid receipt policy");
  const leaseMs = decide("recovery", "receiptLease", { timeoutMs, maxAttempts, backoffMs });
  if (!leaseMs) throw TypeError("Invalid receipt policy");
  return { timeoutMs, maxAttempts, backoffMs, leaseMs };
}

export async function interruptible(signal, invoke) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(new DOMException("Operation aborted", "AbortError"));
    signal.addEventListener("abort", abort, { once: true });
  });
  try {
    const value = await Promise.race([cancelled, invoke(signal)]);
    signal.throwIfAborted();
    return value;
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// Only status and parsed Retry-After cross the boundary. Preserve the
// distinction between an absent HTTP status and an invalid status value.
export function failureFacts(error) {
  const code = error?.status;
  const status = code == null ? null : Number.isSafeInteger(code) ? code : false;
  const raw = error?.retryAfter;
  if (typeof raw !== "string" && typeof raw !== "number") return { status };
  const value = String(raw).trim();
  return /^\d+$/.test(value)
    ? { status, seconds: Number(value) }
    : { status, date: Date.parse(value) };
}

// Only the read-only callback can be retried. Never return a transport
// exception, URL, provider payload or original AbortSignal reason to a client.
export async function lookupWithDeadline({
  signal,
  lookup,
  checkLease,
  notify,
  now,
  policy,
  expires,
  rememberCooldown,
}) {
  const { maxAttempts, backoffMs, timeoutMs } = policy;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    signal.throwIfAborted();
    if (!checkLease()) return {};
    const controller = new AbortController();
    const stop = () => controller.abort();
    signal.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, timeoutMs);
    try {
      return { receipt: await interruptible(controller.signal, lookup) };
    } catch (error) {
      signal.throwIfAborted();
      const timeout = controller.signal.aborted;
      const { cooldown, delay } = decide("recovery", "retry", {
        ...failureFacts(error),
        timeout,
        aborted: error?.name === "AbortError",
        now: now(),
        expires,
        attempt,
        policy: { timeoutMs, maxAttempts, backoffMs },
      });
      rememberCooldown(cooldown);
      notify(timeout ? "receipt_timeout" : "receipt_unavailable");
      // A longer server cooldown survives process restarts. We never sleep
      // beyond our lease or resume a write while waiting for one.
      if (!delay) return {};
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
      await sleep(delay, undefined, { signal });
      if (cooldown > now()) return {};
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", stop);
    }
  }
}

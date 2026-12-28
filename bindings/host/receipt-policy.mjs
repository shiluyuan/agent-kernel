import { setTimeout as sleep } from "node:timers/promises";
import { policy as rustPolicy } from "./rust-policy.mjs";

export function receiptPolicy(options = {}) {
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxAttempts = options.maxAttempts ?? 2;
  const backoffMs = options.backoffMs ?? 200;
  const args = [timeoutMs, maxAttempts, backoffMs];
  // Validate representation before converting to Wasm u32.
  if (!args.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff))
    throw TypeError("Invalid receipt policy");
  const leaseMs = rustPolicy().receipt_lease(...args);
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

function retryAfter(error, now) {
  const raw = error?.retryAfter;
  if (typeof raw !== "string" && typeof raw !== "number") return 0;
  const seconds = String(raw).trim();
  const until = /^\d+$/.test(seconds)
    ? now + Number(seconds) * 1000
    : Date.parse(seconds);
  return Number.isSafeInteger(until) && until > now ? until : 0;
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
      const status = error?.status;
      // Zero denotes a transport failure. A malformed status must never
      // wrap to a retryable HTTP code at the Wasm boundary.
      const code = timeout || (status == null && error?.name !== "AbortError")
        ? 0 : Number.isInteger(status) && status >= 100 && status <= 599 ? status : -1;
      const time = now();
      const cooldown = retryAfter(error, time);
      rememberCooldown(cooldown);
      const delay = rustPolicy().receipt_retry(timeoutMs, maxAttempts, backoffMs,
        attempt, code, cooldown - time, expires - time);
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

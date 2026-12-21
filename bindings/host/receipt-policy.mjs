import { setTimeout as sleep } from "node:timers/promises";

const bounded = (value, max) => {
  if (!Number.isSafeInteger(value) || value < 1 || value > max)
    throw TypeError("Invalid receipt policy");
  return value;
};

export function receiptPolicy(options = {}) {
  const timeoutMs = bounded(options.timeoutMs ?? 5000, 60000);
  const maxAttempts = bounded(options.maxAttempts ?? 2, 5);
  const backoffMs = bounded(options.backoffMs ?? 200, 5000);
  // The lease fences an abandoned reader. The wall-clock budget for live
  // requests is enforced separately, even when an adapter ignores its signal.
  const leaseMs =
    maxAttempts * timeoutMs + (2 ** (maxAttempts - 1) - 1) * backoffMs + 500;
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

const retryable = new Set([408, 429, 500, 502, 503, 504]);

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
      const transient =
        timeout ||
        retryable.has(status) ||
        (status == null && error?.name !== "AbortError");
      const time = now();
      const cooldown = retryAfter(error, time);
      rememberCooldown(cooldown);
      const delay = Math.max(cooldown - time, backoffMs * 2 ** (attempt - 1));
      notify(timeout ? "receipt_timeout" : "receipt_unavailable");
      // A longer server cooldown survives process restarts. We never sleep
      // beyond our lease or resume a write while waiting for one.
      if (
        !transient ||
        attempt === maxAttempts ||
        time + delay + timeoutMs >= expires
      )
        return {};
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

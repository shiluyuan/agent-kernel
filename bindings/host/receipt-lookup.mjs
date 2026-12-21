import { isDeepStrictEqual } from "node:util";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { lookupWithDeadline } from "./receipt-policy.mjs";

// The reservation is shared by all processes opening this SQLite store.
// Only an encrypted record contains tool identifiers. No SQLite transaction
// is held during a network request, backoff or follower wait.
export function receiptReconciler({
  lookupReceipt,
  policy,
  now,
  warn,
  transaction,
  current,
  permit,
  copy,
  id,
  check,
  conflict,
  commit,
  read,
  write,
  remove,
  cleanup,
  closed,
  standalone,
}) {
  const active = new Set();
  const notify = (code) => {
    try {
      Promise.resolve(warn(code)).catch(() => {});
    } catch {}
  };

  function verify(ticket, result) {
    if (ticket.kind === "tool") {
      check(
        result.kind === "tool" &&
          ticket.claim === result.claim &&
          ticket.toolCallId === result.id &&
          ["resolved", "failed"].includes(result.status),
        "Mismatched tool receipt",
      );
    } else {
      check(
        result.kind === "continuation" &&
          result.turn?.events?.[0]?.runId === ticket.nextRunId,
        "Mismatched continuation receipt",
      );
    }
  }

  function authorization(s, k, head, runId, toolCallId, prior) {
    if (toolCallId === undefined) {
      permit(s, "continue");
      // A competing process already committed the reserved continuation.
      if (prior && head.active === prior.nextRunId) return null;
      const r = current(k, head, runId);
      if (!r.next) throw new conflict("No reserved continuation");
      if (
        (r.reservedVersion !== undefined &&
          head.version !== r.reservedVersion) ||
        !isDeepStrictEqual(r.next.state, head.value)
      )
        throw new conflict("Stale reservation");
      for (const job of r.jobs) {
        if (job.answer?.status !== "resolved") continue;
        permit(s, "present", job);
        permit(s, "resolve", job);
        if (job.expiresAt !== undefined)
          check(Date.parse(job.expiresAt) > now(), "Expired action");
      }
      return { kind: "continuation", runId, nextRunId: r.next.runId };
    }
    const r = current(k, head, runId);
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
  }

  async function reconcile(scope, run, options = {}) {
    standalone();
    const s = copy(scope),
      runId = id(run),
      { toolCallId } = options;
    const signal = options.signal
      ? AbortSignal.any([options.signal, closed])
      : closed;
    check(typeof lookupReceipt === "function", "Missing receipt lookup");
    signal.throwIfAborted();
    const name = "receipt:" + runId,
      item = toolCallId ?? null;
    const token = randomUUID(),
      expires = now() + policy.leaseMs;
    let ticket;
    function inspect(k) {
      const entries = read(k, name) ?? [];
      const lease = entries.find((e) => e.item === item);
      const others = entries.filter((e) => e.item !== item && e.until > now());
      return { lease, others };
    }
    const role = transaction(s, "reconcile", (k, head) => {
      ticket = authorization(s, k, head, runId, toolCallId);
      if (!ticket) return "settled";
      const { lease, others } = inspect(k);
      if (lease?.until > now()) return lease.token ? "wait" : "cooldown";
      write(k, name, [...others, { item, token, until: expires }]);
      return "leader";
    });
    if (role === "settled") return "settled";
    if (role === "cooldown") return "unknown";
    const inspectResult = (result) =>
      transaction(s, "reconcile", (k, head) => {
        const currentTicket = authorization(
          s,
          k,
          head,
          runId,
          toolCallId,
          ticket,
        );
        if (!currentTicket) return "settled";
        const { lease } = inspect(k);
        if (!lease?.token || lease.until <= now()) return "unknown";
        if (role === "wait") return "wait";
        if (lease.token !== token) return "unknown";
        if (!result) return "leader";
        commit(s, runId, result);
        return "settled";
      });
    if (role === "wait") {
      // A follower never takes over by itself. In particular, a missing
      // receipt does not fan out into a fresh lookup from every subscriber.
      const end = performance.now() + policy.leaseMs;
      for (
        let delay = 15;
        performance.now() < end;
        delay = Math.min(250, delay * 2)
      ) {
        await sleep(delay, undefined, { signal });
        signal.throwIfAborted();
        const status = inspectResult();
        if (status !== "wait") return status;
      }
      return "unknown";
    }

    let cooldown = 0;
    function release() {
      if (!active.delete(release)) return;
      transaction(s, cleanup, (k) => {
        const { lease, others } = inspect(k);
        if (lease?.token !== token) return;
        if (cooldown > now()) others.push({ item, until: cooldown });
        if (others.length) write(k, name, others);
        else remove(k, name);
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
        lookup: (stop) =>
          lookupReceipt(
            { ownerId, agentId, threadId, provider },
            copy(ticket),
            stop,
          ),
        checkLease: () => inspectResult() === "leader",
      });
      signal.throwIfAborted();
      if (result.receipt == null) {
        if (inspectResult() === "settled") return "settled";
        notify("receipt_unknown");
        return "unknown";
      }
      let receipt;
      try {
        receipt = copy(result.receipt);
      } catch {
        throw new TypeError("Invalid receipt");
      }
      verify(ticket, receipt);
      return inspectResult(receipt);
    } finally {
      release();
    }
  }

  return {
    reconcile,
    unknown() {
      notify("receipt_unknown");
      return "unknown";
    },
    close() {
      for (const release of active) release();
    },
  };
}

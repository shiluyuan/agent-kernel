import { randomUUID } from "node:crypto";
import { decide } from "./rust-policy.mjs";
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
  permitContinuation,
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
    const tool = ticket.kind === "tool";
    const status = tool && result.status;
    const matches =
      result.kind === ticket.kind &&
      (tool
        ? ticket.toolCallId === result.id
        : result.turn?.events?.[0]?.runId === ticket.nextRunId);
    check(
      decide("recovery", "verify", {
        kind: ticket.kind,
        matches,
        claim: tool && ticket.claim === result.claim,
        status: typeof status === "string" && /^[a-z]{1,16}$/.test(status) ? status : null,
      }),
      tool ? "Mismatched tool receipt" : "Mismatched continuation receipt",
    );
  }

  function authorization(s, k, head, runId, toolCallId, prior) {
    if (toolCallId === undefined) {
      permit(s, "continue");
      // A competing process already committed the reserved continuation.
      if (prior && head.active === prior.nextRunId) return null;
      const r = current(k, head, runId);
      if (decide("recovery", "ticket", { kind: "continuation", next: !!r.next }) !== "lookup")
        throw new conflict("No reserved continuation");
      permitContinuation(s, head, r, head.version);
      return { kind: "continuation", runId, nextRunId: r.next.runId };
    }
    const r = current(k, head, runId);
    const job = r.jobs.find((j) => j.kind === "tool" && j.id === id(toolCallId));
    check(job, "Unknown tool");
    permit(s, "present", job);
    permit(s, "reconcile", job);
    const action = decide("recovery", "ticket", {
      kind: "tool",
      answered: !!job.answer,
      claimed: !!job.claim,
      next: !!r.next,
    });
    if (action === "settled") return null;
    if (action !== "lookup") throw new conflict("No claimed action");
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
    const signal = options.signal ? AbortSignal.any([options.signal, closed]) : closed;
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
      const { lease, others } = inspect(k);
      const action = decide("recovery", "reserve", {
        pending: !!ticket,
        active: lease?.until > now(),
        token: !!lease?.token,
      });
      if (action === "leader") write(k, name, [...others, { item, token, until: expires }]);
      return action;
    });
    if (role === "settled") return "settled";
    if (role === "cooldown") return "unknown";
    const inspectResult = (result) =>
      transaction(s, "reconcile", (k, head) => {
        const currentTicket = authorization(s, k, head, runId, toolCallId, ticket);
        const { lease } = inspect(k);
        const action = decide("recovery", "inspect", {
          pending: !!currentTicket,
          active: lease?.until > now(),
          token: !!lease?.token,
          role,
          owns: lease?.token === token,
          result: !!result,
        });
        if (action !== "commit") return action;
        commit(s, runId, result);
        return "settled";
      });
    if (role === "wait") {
      // A follower never takes over by itself. In particular, a missing
      // receipt does not fan out into a fresh lookup from every subscriber.
      const end = performance.now() + policy.leaseMs;
      for (
        let delay = decide("recovery", "poll", {});
        performance.now() < end;
        delay = decide("recovery", "poll", { delay })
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
          lookupReceipt({ ownerId, agentId, threadId, provider }, copy(ticket), stop),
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

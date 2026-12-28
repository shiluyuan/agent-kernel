import {
  interruptible,
  receiptPolicy as validatePolicy,
} from "./receipt-policy.mjs";
import { receiptReconciler } from "./receipt-lookup.mjs";
import { policy as kernelPolicy } from "./rust-policy.mjs";
import { isDeepStrictEqual as equal } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { Buffer } from "node:buffer";
export class TurnConflict extends Error {}
const check = (ok, message = "Invalid turn") => {
  if (!ok) throw new TypeError(message);
};
function id(value) {
  check(
    typeof value === "string" &&
      value.trim() &&
      value.length <= 512 &&
      !value.includes("\0"),
    "Invalid identity",
  );
  return value;
}
function json(v) {
  const value = JSON.stringify(v, (_, x) => {
    if (
      typeof x === "bigint" ||
      typeof x === "function" ||
      typeof x === "symbol" ||
      (typeof x === "number" && !Number.isFinite(x))
    )
      throw new TypeError("Invalid JSON");
    return x;
  });
  check(
    value !== undefined && Buffer.byteLength(value) <= 8 * 1024 * 1024,
    "Invalid or oversized value",
  );
  return value;
}
const copy = (v) => JSON.parse(json(v));

function identity(s) {
  return json([s.ownerId, s.agentId, s.provider, s.threadId].map(id));
}
function privateHistory(messages, events, warn) {
  const history = copy(messages);
  check(
    Array.isArray(history) &&
      new Set(history.map((m) => id(m.id))).size === history.length,
    "Invalid message history",
  );
  const byId = new Map(history.map((m) => [m.id, m])),
    calls = new Map();
  for (const m of history)
    for (const call of m.toolCalls ?? []) {
      check(!calls.has(id(call.id)), "Duplicate tool call");
      calls.set(call.id, call);
    }
  // The SDK's reconciled final history is authoritative. Later snapshots can
  // replace or withdraw earlier opaque values, including nested tool values.
  for (const event of events) {
    if (event.type === "MESSAGES_SNAPSHOT") {
      for (const m of event.messages) {
        const target = byId.get(m.id);
        if (!target) continue;
        delete target.encryptedValue;
        if (m.encryptedValue !== undefined)
          target.encryptedValue = m.encryptedValue;
        for (const c of m.toolCalls ?? []) {
          const call = calls.get(c.id);
          if (!call) continue;
          delete call.encryptedValue;
          if (c.encryptedValue !== undefined)
            call.encryptedValue = c.encryptedValue;
        }
      }
    }
    if (event.type !== "REASONING_ENCRYPTED_VALUE") continue;
    check(
      ["tool-call", "message"].includes(event.subtype) &&
        typeof event.encryptedValue === "string",
    );
    const target = (event.subtype === "message" ? byId : calls).get(
      event.entityId,
    );
    if (!target || target.role === "activity") {
      warn("opaque_target_unavailable");
      continue;
    }
    target.encryptedValue = event.encryptedValue;
  }
  return { history, calls };
}
function pendingJobs(events, terminal, calls, history) {
  const started = new Set(),
    answered = new Set();
  let fragment;
  for (const e of events) {
    if (e.subagentRunId !== undefined) continue;
    if (e.type === "TOOL_CALL_START" || e.type === "TOOL_CALL_CHUNK") {
      fragment = e.toolCallId ?? fragment;
      started.add(id(fragment));
    } else if (e.type === "TOOL_CALL_RESULT") answered.add(id(e.toolCallId));
  }
  const open = [...started].filter((k) => !answered.has(k));
  const named = terminal.outcome?.pendingToolCallIds;
  if (named?.length) check(equal(named, open), "Pending call order mismatch");
  const requests =
    terminal.outcome?.type === "interrupt" ? terminal.outcome.interrupts : [];
  check(
    Array.isArray(requests) &&
      new Set(requests.map((q) => id(q.id))).size === requests.length,
  );
  if (terminal.outcome?.type === "interrupt")
    check(requests.length, "Missing interrupts");
  return [
    ...requests.map((q) => ({
      kind: "interrupt",
      id: q.id,
      prompt: q.message ?? q.reason,
      reason: q.reason,
      expiresAt: q.expiresAt,
      schema: q.responseSchema,
    })),
    ...open.map((k) => {
      const call = calls.get(k);
      check(
        call && !history.some((m) => m.role === "tool" && m.toolCallId === k),
        "Unresolved tool/history mismatch",
      );
      return {
        kind: "tool",
        id: k,
        name: id(call.function.name),
        input: JSON.parse(call.function.arguments || "{}"),
      };
    }),
  ];
}
function toolsResponse(job, reply) {
  const content = reply.content ?? "";
  check(
    typeof content === "string" || Array.isArray(content),
    "Invalid tool content",
  );
  if (reply.status !== "resolved")
    check(reply.content === undefined, "Failed tool cannot supply a result");
  return {
    id: randomUUID(),
    role: "tool",
    toolCallId: job.id,
    content,
    ...(reply.status === "resolved" ? {} : { error: reply.status }),
  };
}
/** Host only. Scope is built from authenticated server context, never request JSON.
 * Pass SDK-validated events and final history, not presentation rows. */
export function openAgentTurns({
  filename,
  key,
  authorize,
  validate,
  validateState,
  lookupReceipt,
  receiptPolicy,
  now = Date.now,
  warn = () => {},
}) {
  check(
    key instanceof Uint8Array &&
      key.length === 32 &&
      typeof authorize === "function" &&
      typeof validate === "function" &&
      typeof validateState === "function",
    "Host policy and a 32-byte key are required",
  );
  const policy = validatePolicy(receiptPolicy);
  const shutdown = new AbortController();
  const cleanup = Symbol();
  const secret = Buffer.from(key);
  const db = new DatabaseSync(filename, { timeout: 3000 });
  db.exec(`CREATE TABLE IF NOT EXISTS single_agent_records(
  scope TEXT NOT NULL, name TEXT NOT NULL, payload BLOB NOT NULL, PRIMARY KEY(scope,name)
 ) WITHOUT ROWID`);
  const erase = db.prepare(
    "DELETE FROM single_agent_records WHERE scope=? AND name=?",
  );
  function standalone() {
    shutdown.signal.throwIfAborted();
    check(!db.isTransaction, "Dispatch inside a transaction");
  }
  const select = db.prepare(
    "SELECT payload FROM single_agent_records WHERE scope=? AND name=?",
  );
  const upsert = db.prepare(
    "INSERT INTO single_agent_records VALUES(?,?,?) ON CONFLICT(scope,name) DO UPDATE SET payload=excluded.payload",
  );
  function read(scope, name) {
    const row = select.get(scope, name);
    if (!row) return;
    const data = Buffer.from(row.payload),
      cipher = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(json([scope, name])));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(
      Buffer.concat([
        cipher.update(data.subarray(28)),
        cipher.final(),
      ]).toString("utf8"),
    );
  }
  function write(scope, name, value) {
    const iv = randomBytes(12),
      cipher = createCipheriv("aes-256-gcm", secret, iv);
    cipher.setAAD(Buffer.from(json([scope, name])));
    const data = Buffer.concat([
      cipher.update(json(value), "utf8"),
      cipher.final(),
    ]);
    upsert.run(scope, name, Buffer.concat([iv, cipher.getAuthTag(), data]));
  }
  function permit(s, op, job) {
    if (authorize(copy(s), op, job ? copy(job) : undefined) !== true)
      throw Error("Access denied");
  }
  function permitResolution(s, job) {
    permit(s, "present", job);
    permit(s, "resolve", job);
    if (job.expiresAt !== undefined)
      check(Date.parse(job.expiresAt) > now(), "Expired action");
  }
  function checkReservation(h, r, expectedVersion) {
    if (!kernelPolicy().session_continuation(
      expectedVersion === h.version,
      r.reservedVersion !== undefined,
      r.reservedVersion === h.version,
      equal(r.next.state, h.value),
    ))
      throw new TurnConflict("Stale reservation");
  }
  function permitContinuation(s, h, r, expectedVersion) {
    if (r.next) checkReservation(h, r, expectedVersion);
    for (const job of r.jobs)
      if (job.answer?.status === "resolved") permitResolution(s, job);
  }
  function transaction(s, op, fn) {
    const scope = identity(s);
    if (op !== cleanup) permit(s, op);
    // A stage can commit a turn, its tool result and its projection together.
    const nested = db.isTransaction;
    db.exec(nested ? "SAVEPOINT agent_stage" : "BEGIN IMMEDIATE");
    try {
      const head = read(scope, "head") ?? {
        version: 0,
        value: {},
        active: null,
      };
      const result = fn(scope, head);
      db.exec(nested ? "RELEASE agent_stage" : "COMMIT");
      return result;
    } catch (e) {
      db.exec(
        nested ? "ROLLBACK TO agent_stage; RELEASE agent_stage" : "ROLLBACK",
      );
      throw e;
    }
  }
  function update(s, scope, head, version, value) {
    if (version !== head.version) throw new TurnConflict("State changed");
    check(validateState(copy(value), copy(s)) === true, "Invalid shared state");
    head.version++;
    head.value = copy(value);
    write(scope, "head", head);
  }
  const state = (h) => copy({ version: h.version, value: h.value });
  function view(s, record) {
    const pending = record.jobs.filter((job) => !job.answer);
    return copy({
      runId: record.runId,
      closed: !!record.next,
      pending: pending.map((job) => {
        const allowed = authorize(copy(s), "present", copy(job)) === true;
        // No hidden question, schema, tool name or input crosses this boundary.
        const { claim, ...publicJob } = job;
        return allowed
          ? { ...publicJob, ...(claim ? { claimed: true } : {}) }
          : { kind: job.kind, id: job.id, denied: true };
      }),
    });
  }
  function current(scope, head, runId) {
    const r = read(scope, "run:" + id(runId));
    if (!r || head.active !== runId) throw new TurnConflict("Turn unavailable");
    return r;
  }
  const recovery = Symbol();
  const receipts = receiptReconciler({
    lookupReceipt,
    policy,
    now,
    warn,
    read,
    write,
    cleanup,
    standalone,
    closed: shutdown.signal,
    remove: (scope, name) => erase.run(scope, name),
    transaction,
    current,
    permit,
    permitContinuation,
    copy,
    id,
    check,
    conflict: TurnConflict,
    commit: (s, run, result) =>
      result.kind === "tool"
        ? api.answer(s, run, result, recovery)
        : api.record(s, result.turn),
  });
  const api = {
    reconcile: receipts.reconcile,
    checkpoint(s, name) {
      return transaction(
        s,
        "read",
        (k) =>
          read(k, "checkpoint:" + id(name)) ?? { revision: 0, value: null },
      );
    },
    commitCheckpoint(s, name, expected, change) {
      check(
        typeof change === "function" &&
          change.constructor.name !== "AsyncFunction",
        "Synchronous mutation required",
      );
      return transaction(s, "write", (k) => {
        permit(s, "read");
        const key = "checkpoint:" + id(name);
        const prev = read(k, key) ?? { revision: 0, value: null };
        if (prev.revision !== expected)
          throw new TurnConflict("Checkpoint changed");
        const value = change(prev.value);
        check(!value?.then, "Async mutation");
        if ((read(k, key)?.revision ?? 0) !== expected)
          throw new TurnConflict("Nested checkpoint changed");
        const next = { revision: expected + 1, value: copy(value) };
        write(k, key, next);
        return next;
      });
    },
    async executeTool(s, runId, toolCallId, execute, signal) {
      standalone();
      s = copy(s);
      signal = signal
        ? AbortSignal.any([signal, shutdown.signal])
        : shutdown.signal;
      signal.throwIfAborted();
      // Read and reserve atomically so that two processes cannot both
      // observe an unclaimed job and then race to deliver it.
      const ticket = transaction(s, "read", (k, h) => {
        const r = current(k, h, runId);
        const job = r.jobs.find(
          (j) => j.kind === "tool" && j.id === id(toolCallId),
        );
        if (!job) throw new TurnConflict("Tool not pending");
        permit(s, "present", job);
        if (job.answer) return "settled";
        if (job.claim) return "lookup";
        check(typeof execute === "function", "Executor required");
        return api.claim(s, runId, toolCallId);
      });
      if (ticket === "settled") return "settled";
      if (ticket === "lookup") {
        if (!lookupReceipt) return receipts.unknown();
        return api.reconcile(s, runId, { toolCallId, signal });
      }
      // The claim doubles as an idempotency key. Never issue the write again,
      // even after abort or a lost response. Only query its receipt.
      let content;
      try {
        content = await interruptible(signal, (stop) =>
          execute(copy(ticket), stop),
        );
        check(
          typeof content === "string" || Array.isArray(content),
          "Missing tool result",
        );
      } catch {
        signal?.throwIfAborted();
        if (!lookupReceipt) return receipts.unknown();
        return api.reconcile(s, runId, { toolCallId, signal });
      }
      signal?.throwIfAborted();
      api.answer(s, runId, {
        id: toolCallId,
        kind: "tool",
        status: "resolved",
        claim: ticket.claim,
        content,
      });
      return "settled";
    },
    loadState(s) {
      return transaction(s, "read", (_, h) => state(h));
    },
    saveState(s, version, value) {
      return transaction(s, "write", (k, h) => {
        update(s, k, h, version, value);
        return state(h);
      });
    },
    record(s, input) {
      const { events, messages, baseVersion, state: value } = copy(input);
      const start = events[0],
        end = events.at(-1),
        runId = id(start.runId);
      check(
        start.type === "RUN_STARTED" &&
          start.threadId === s.threadId &&
          end.type === "RUN_FINISHED" &&
          end.threadId === s.threadId &&
          end.runId === runId,
        "Invalid run boundaries",
      );
      check(
        !events
          .slice(1, -1)
          .some(
            (e) =>
              ["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(e.type) ||
              (e.threadId !== undefined && e.threadId !== s.threadId) ||
              (e.runId !== undefined && e.runId !== runId),
          ),
        "Mixed runs",
      );
      const { history, calls } = privateHistory(messages, events, warn);
      const jobs =
        end.outcome?.type === "cancelled"
          ? []
          : pendingJobs(events, end, calls, history);
      return transaction(s, "record", (k, h) => {
        if (read(k, "run:" + runId)) throw new TurnConflict("Duplicate run");
        if (h.active) {
          const previous = current(k, h, h.active);
          if (
            (previous.jobs.length && !previous.next) ||
            (previous.next && previous.next.runId !== runId)
          )
            throw new TurnConflict("Pending or reserved turn");
          if (previous.next) checkReservation(h, previous, h.version);
        }
        if (value !== undefined) update(s, k, h, baseVersion, value);
        const record = { runId, history, jobs };
        write(k, "run:" + runId, record);
        h.active = runId;
        write(k, "head", h);
        return view(s, record);
      });
    },
    pending(s, runId) {
      return transaction(s, "read", (k, h) => view(s, current(k, h, runId)));
    },
    claim(s, runId, toolCallId) {
      return transaction(s, "claim", (k, h) => {
        const r = current(k, h, runId),
          job = r.jobs.find(
            (j) => j.kind === "tool" && j.id === id(toolCallId),
          );
        check(job, "Unknown tool");
        permit(s, "present", job);
        permit(s, "execute", job);
        if (job.claim || job.answer || r.next)
          throw new TurnConflict("Action already claimed");
        job.claim = randomUUID();
        write(k, "run:" + runId, r);
        return {
          id: job.id,
          name: job.name,
          input: job.input,
          claim: job.claim,
        };
      });
    },
    answer(s, runId, answer, mode) {
      const reply = copy(answer);
      return transaction(s, "answer", (k, h) => {
        const r = current(k, h, runId),
          job = r.jobs.find((j) => j.id === reply.id && j.kind === reply.kind);
        check(job, "Unknown action");
        if (mode === recovery) {
          permit(s, "reconcile", job);
          permit(s, "present", job);
        }
        if (job.answer) {
          if (!equal(job.answer, reply)) {
            if (
              job.kind !== "interrupt" ||
              reply.status !== "cancelled" ||
              r.next
            )
              throw new TurnConflict("Already answered");
          } else return view(s, r);
        }
        if (r.next) throw new TurnConflict("Already continued");
        check(
          [
            "resolved",
            "cancelled",
            ...(job.kind === "tool" ? ["failed", "denied", "timeout"] : []),
          ].includes(reply.status),
          "Invalid status",
        );
        const allowed =
          job.kind === "tool"
            ? ["kind", "id", "status", "content", "claim"]
            : ["kind", "id", "status", "payload"];
        check(
          Object.keys(reply).every((k) => allowed.includes(k)),
          "Invalid answer fields",
        );
        if (job.kind === "tool") {
          if (["resolved", "failed"].includes(reply.status))
            check(job.claim && reply.claim === job.claim, "Missing tool claim");
          else if (job.claim)
            throw new TurnConflict("External result requires reconciliation");
        }
        if (reply.status === "resolved") {
          permitResolution(s, job);
          check(
            validate(copy(job), copy(reply), copy(s)) === true,
            "Invalid answer",
          );
        } else
          check(
            reply.payload === undefined && reply.content === undefined,
            "Cancellation cannot grant permission",
          );
        if (job.kind === "tool") job.result = toolsResponse(job, reply);
        job.answer = reply;
        write(k, "run:" + runId, r);
        return view(s, r);
      });
    },
    // Only the provider adapter may access this input. A duplicate reservation
    // is distinguishable so a caller never repeats a non-idempotent POST.
    prepare(s, runId, nextRunId, expectedVersion) {
      id(nextRunId);
      return transaction(s, "continue", (k, h) => {
        const r = current(k, h, runId);
        if (r.next) {
          if (r.next.runId !== nextRunId)
            throw new TurnConflict("Already continued");
          permitContinuation(s, h, r, expectedVersion);
          return { fresh: false, input: r.next };
        }
        if (h.version !== expectedVersion)
          throw new TurnConflict("State changed");
        if (read(k, "run:" + nextRunId)) throw new TurnConflict("Reused run");
        check(
          r.jobs.every((j) => j.answer),
          "Outstanding actions",
        );
        permitContinuation(s, h, r, expectedVersion);
        const messages = [...r.history],
          resume = [];
        for (const job of r.jobs) {
          const a = job.answer;
          if (job.kind === "tool") messages.push(job.result);
          else
            resume.push({
              interruptId: job.id,
              status: a.status,
              ...(a.payload !== undefined ? { payload: a.payload } : {}),
            });
        }
        r.reservedVersion = expectedVersion;
        r.next = {
          threadId: s.threadId,
          protocolVersion: "1.0",
          runId: nextRunId,
          state: h.value,
          messages,
          ...(resume.length ? { resume } : {}),
        };
        write(k, "run:" + runId, r);
        return { fresh: true, input: r.next };
      });
    },
    close() {
      if (shutdown.signal.aborted) return;
      shutdown.abort();
      try {
        receipts.close();
      } finally {
        db.close();
        secret.fill(0);
      }
    },
  };
  return api;
}

// Extensions receive only authenticated routing metadata. Provider payloads,
// credentials and private history remain inside the dispatch closure.
export function createAgentPipeline({
  authorize,
  middleware = [],
  observe = () => {},
}) {
  const chain = middleware.slice();
  check(
    typeof authorize === "function" &&
      chain.every((fn) => typeof fn === "function"),
    "Invalid pipeline",
  );
  return async function dispatch(
    scope,
    runId,
    execute,
    signal = new AbortController().signal,
  ) {
    identity(scope);
    const { ownerId, agentId, threadId, provider } = scope;
    const context = Object.freeze({
      ownerId,
      agentId,
      threadId,
      provider,
      runId: id(runId),
    });
    let dispatched = false,
      output;
    const guard = async () => {
      signal.throwIfAborted();
      if ((await authorize(context)) !== true) throw Error("Access denied");
      signal.throwIfAborted();
    };
    const notify = (status) => {
      try {
        Promise.resolve(observe(context, status)).catch(() => {});
      } catch {}
    };
    async function stage(i) {
      signal.throwIfAborted();
      if (i === chain.length) {
        await guard();
        check(!dispatched, "Duplicate dispatch");
        dispatched = true;
        output = await execute(signal);
        return;
      }
      let open = true,
        pending;
      try {
        await chain[i](context, () => {
          check(open && !pending, "Repeated or late next");
          pending = Promise.resolve().then(() => stage(i + 1));
          pending.catch(() => {});
          return pending;
        });
        check(pending, "Dispatch blocked");
      } finally {
        open = false;
        if (pending) await pending;
      }
    }
    try {
      await guard();
      notify("started");
      await stage(0);
      notify("succeeded");
      return output;
    } catch (error) {
      notify(signal.aborted ? "cancelled" : dispatched ? "failed" : "blocked");
      throw error;
    }
  };
}

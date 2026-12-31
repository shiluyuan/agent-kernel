import { interruptible, receiptPolicy as validatePolicy, } from "./receipt-policy.mjs";
import { receiptReconciler } from "./receipt-lookup.mjs";
import { decide } from "./rust-policy.mjs";
import { isDeepStrictEqual as equal } from "node:util";
import { privateStore } from "./private-store.mjs";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, } from "node:crypto";
import { Buffer } from "node:buffer";
export class TurnConflict extends Error {
}
const check = (ok, message = "Invalid turn") => {
    if (!ok)
        throw new TypeError(message);
};
function id(value) {
    check(typeof value === "string" && value.trim() && value.length <= 512 && !value.includes("\0"), "Invalid identity");
    return value;
}
function json(v) {
    const value = JSON.stringify(v, (_, x) => {
        if (typeof x === "bigint" || typeof x === "function" || typeof x === "symbol" ||
            (typeof x === "number" && !Number.isFinite(x)))
            throw new TypeError("Invalid JSON");
        return x;
    });
    check(value !== undefined && Buffer.byteLength(value) <= 8 * 1024 * 1024, "Invalid or oversized value");
    return value;
}
const copy = (v) => JSON.parse(json(v));
function identity(s) {
    return json([s.ownerId, s.agentId, s.provider, s.threadId].map(id));
}
function turn(op, facts) {
    const result = decide("turns", op, facts);
    if (result.conflict)
        throw new TurnConflict(result.conflict);
    check(!result.error, result.error);
    return result;
}
// Only local indices cross the boundary. The SDK's final messages are already
// isolated by record(). Keep provider text and opaque values in that copy.
function assemble(scope, events, history, warn) {
    const start = events[0], end = events.at(-1), runId = id(start.runId);
    const same = e => e.threadId === scope.threadId && e.runId === runId;
    check(start.type === "RUN_STARTED" && end.type === "RUN_FINISHED" && same(start) && same(end), "Invalid run boundaries");
    check(Array.isArray(history), "Invalid message history");
    const outcome = end.outcome, cancelled = outcome?.type === "cancelled";
    const requests = outcome?.type === "interrupt" ? outcome.interrupts : null;
    if (outcome?.type === "interrupt")
        check(Array.isArray(requests));
    const named = cancelled ? null : outcome?.pendingToolCallIds;
    if (named?.length)
        check(Array.isArray(named), "Pending call order mismatch");
    const ids = new Map(), values = [], stream = [];
    const tag = (k) => {
        if (!ids.has(k))
            ids.set(k, ids.size);
        return ids.get(k);
    };
    const ref = (v) => [tag(v.id), values.push(v.encryptedValue) - 1];
    for (let i = 1; i < events.length - 1; i++) {
        const e = events[i];
        check(!["RUN_STARTED", "RUN_FINISHED", "RUN_ERROR"].includes(e.type) &&
            (e.threadId === undefined || e.threadId === scope.threadId) &&
            (e.runId === undefined || e.runId === runId), "Mixed runs");
        if (e.type === "MESSAGES_SNAPSHOT") {
            stream.push({ snapshot: e.messages.map((m) => [...ref(m), (m.toolCalls ?? []).map(ref)]) });
        }
        else if (e.type === "REASONING_ENCRYPTED_VALUE") {
            check(["tool-call", "message"].includes(e.subtype) && typeof e.encryptedValue === "string");
            stream.push({
                opaque: [e.subtype === "tool-call", tag(e.entityId), values.push(e.encryptedValue) - 1],
            });
        }
        else if (!cancelled && e.subagentRunId === undefined) {
            if (e.type === "TOOL_CALL_START" || e.type === "TOOL_CALL_CHUNK")
                stream.push({ start: e.toolCallId == null ? null : tag(id(e.toolCallId)) });
            if (e.type === "TOOL_CALL_RESULT")
                stream.push({ result: tag(id(e.toolCallId)) });
        }
    }
    const calls = history.flatMap((m) => m.toolCalls ?? []);
    const targets = history.concat(calls);
    const target = (m) => [tag(id(m.id)), m.role === "activity"];
    const plan = turn("history", {
        messages: history.map((m) => [...target(m), m.role === "tool" ? tag(m.toolCallId) : null]),
        calls: calls.map(target),
        events: stream,
        cancelled,
        named: named?.length ? named.map(tag) : [],
        interrupts: requests?.map((q) => tag(id(q.id))),
    });
    for (let i = 0; i < plan.warnings; i++)
        warn("opaque_target_unavailable");
    for (const [slot, value] of plan.writes) {
        if (values[value] === undefined)
            delete targets[slot].encryptedValue;
        else
            targets[slot].encryptedValue = values[value];
    }
    const jobs = (requests ?? []).map(({ id, message, reason, expiresAt, responseSchema }) => ({
        kind: "interrupt", id, prompt: message ?? reason, reason, expiresAt, schema: responseSchema,
    }));
    for (const slot of plan.tools) {
        const { id: key, function: fn } = targets[slot];
        jobs.push({ kind: "tool", id: key, name: id(fn.name), input: JSON.parse(fn.arguments || "{}") });
    }
    return { runId, history, jobs };
}
/** Host only. Scope is built from authenticated server context, never request JSON.
 * Pass SDK-validated events and final history, not presentation rows. */
export function openAgentTurns({ filename, key, authorize, validate, validateState, lookupReceipt, receiptPolicy, now = Date.now, warn = () => { }, }) {
    check(key instanceof Uint8Array && key.length === 32 &&
        [authorize, validate, validateState].every(f => typeof f === "function"), "Host policy and a 32-byte key are required");
    const policy = validatePolicy(receiptPolicy);
    const shutdown = new AbortController();
    const cleanup = Symbol();
    const secret = Buffer.from(key);
    const { db, atomic, commands } = privateStore(filename, "records", { timeout: 3000 });
    function dispatchSignal(signal) {
        shutdown.signal.throwIfAborted();
        check(!db.isTransaction, "Dispatch inside a transaction");
        const stop = signal ? AbortSignal.any([signal, shutdown.signal]) : shutdown.signal;
        stop.throwIfAborted();
        return stop;
    }
    function read(scope, name) {
        const row = commands.read(scope, name);
        if (!row)
            return;
        const data = Buffer.from(row.payload), cipher = createDecipheriv("aes-256-gcm", secret, data.subarray(0, 12));
        cipher.setAAD(Buffer.from(json([scope, name])));
        cipher.setAuthTag(data.subarray(12, 28));
        return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8"));
    }
    function write(scope, name, value) {
        const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", secret, iv);
        cipher.setAAD(Buffer.from(json([scope, name])));
        const data = Buffer.concat([cipher.update(json(value), "utf8"), cipher.final()]);
        commands.write(scope, name, Buffer.concat([iv, cipher.getAuthTag(), data]));
    }
    const allowed = (s, op, job) => authorize(copy(s), op, job && copy(job)) === true;
    function permit(s, op, job) {
        if (!allowed(s, op, job))
            throw Error("Access denied");
    }
    function permitResolution(s, job) {
        permit(s, "present", job);
        permit(s, "resolve", job);
        if (job.expiresAt !== undefined)
            check(Date.parse(job.expiresAt) > now(), "Expired action");
    }
    function continuation(s, op, h, r, version, nextRunId, reused = false) {
        const plan = turn(op, {
            current: h.version === version, reused,
            reserved: r?.next && {
                matches: r.next.runId === nextRunId,
                version: r.reservedVersion === undefined ? null : r.reservedVersion === h.version,
                state: equal(r.next.state, h.value),
            },
            jobs: r?.jobs.map(j => [j.kind === "tool", j.answer?.status]) ?? [],
        });
        for (const slot of plan.authorize ?? [])
            permitResolution(s, r.jobs[slot]);
        return plan;
    }
    function transaction(s, op, fn) {
        const scope = identity(s);
        if (op !== cleanup)
            permit(s, op);
        return atomic(() => fn(scope, read(scope, "head") ?? { version: 0, value: {}, active: null }));
    }
    function update(s, head, version, value) {
        if (version !== head.version)
            throw new TurnConflict("State changed");
        check(validateState(copy(value), copy(s)) === true, "Invalid shared state");
        head.version++;
        head.value = copy(value);
    }
    const state = (h) => copy({ version: h.version, value: h.value });
    function view(s, record) {
        const pending = [];
        for (const job of record.jobs) {
            if (job.answer)
                continue;
            const { claim, ...visible } = job;
            if (claim)
                visible.claimed = true;
            pending.push(allowed(s, "present", job) ? visible : { kind: job.kind, id: job.id, denied: true });
        }
        return copy({ runId: record.runId, closed: !!record.next, pending });
    }
    function current(scope, head, runId) {
        const r = read(scope, "run:" + id(runId));
        if (!r || head.active !== runId)
            throw new TurnConflict("Turn unavailable");
        return r;
    }
    function inRun(s, op, runId, fn) {
        return transaction(s, op, (k, h) => fn(k, h, current(k, h, runId)));
    }
    const recovery = Symbol();
    // A dispatch, direct claim and read-only lookup all inspect the same
    // encrypted action under lock. No private input goes to a receipt lookup.
    function tool(s, k, r, toolCallId, op, execute) {
        const job = r.jobs.find(j => j.kind === "tool" && j.id === id(toolCallId));
        if (job) {
            permit(s, "present", job);
            if (op !== "dispatch")
                permit(s, op === "claim" ? "execute" : "reconcile", job);
        }
        const action = turn(op, {
            executor: typeof execute === "function", found: !!job,
            answered: !!job?.answer, claimed: !!job?.claim, next: !!r.next,
        });
        if (op === "receipt")
            return action === "settled" ? null : {
                kind: "tool", runId: r.runId, toolCallId, name: job.name, claim: job.claim,
            };
        if (action !== "claim")
            return action;
        // Re-read and authorize under the same write lock after callbacks.
        if (op === "dispatch")
            return api.claim(s, r.runId, toolCallId);
        job.claim = randomUUID();
        write(k, "run:" + r.runId, r);
        const { name, input, claim } = job;
        return { id: job.id, name, input, claim };
    }
    const receipts = receiptReconciler({
        lookupReceipt, policy, now, warn, read, write, cleanup, dispatchSignal,
        remove: commands.erase, transaction, copy, id, check,
        authorization(s, k, h, runId, call, prior) {
            if (call !== undefined)
                return tool(s, k, current(k, h, runId), call, "receipt");
            permit(s, "continue");
            if (prior && h.active === prior.nextRunId)
                return null;
            const r = current(k, h, runId), nextRunId = r.next?.runId;
            continuation(s, "reservation", h, r, h.version, nextRunId);
            return { kind: "continuation", runId, nextRunId };
        },
        commit: (s, run, result) => result.kind === "tool"
            ? api.answer(s, run, result, recovery)
            : api.record(s, result.turn),
    });
    const checkpoint = (k, key) => read(k, key) ?? { revision: 0, value: null };
    const api = {
        reconcile: receipts.reconcile,
        checkpoint(s, name) {
            return transaction(s, "read", k => checkpoint(k, "checkpoint:" + id(name)));
        },
        commitCheckpoint(s, name, expected, change) {
            check(typeof change === "function" &&
                change.constructor.name !== "AsyncFunction", "Synchronous mutation required");
            return transaction(s, "write", (k) => {
                permit(s, "read");
                const key = "checkpoint:" + id(name);
                const prev = checkpoint(k, key);
                if (prev.revision !== expected)
                    throw new TurnConflict("Checkpoint changed");
                const value = change(prev.value);
                check(!value?.then, "Async mutation");
                if (checkpoint(k, key).revision !== expected)
                    throw new TurnConflict("Nested checkpoint changed");
                const next = { revision: expected + 1, value: copy(value) };
                write(k, key, next);
                return next;
            });
        },
        async executeTool(s, runId, toolCallId, execute, signal) {
            signal = dispatchSignal(signal);
            s = copy(s);
            const ticket = inRun(s, "read", runId, (k, _, r) => tool(s, k, r, toolCallId, "dispatch", execute));
            const lookup = () => lookupReceipt ? api.reconcile(s, runId, { toolCallId, signal }) : receipts.unknown();
            if (ticket === "settled")
                return ticket;
            if (ticket === "lookup")
                return lookup();
            // The claim doubles as an idempotency key. Never issue the write again,
            // even after abort or a lost response. Only query its receipt.
            let content;
            try {
                content = await interruptible(signal, stop => execute(copy(ticket), stop));
                check(typeof content === "string" || Array.isArray(content), "Missing tool result");
            }
            catch {
                signal.throwIfAborted();
                return lookup();
            }
            signal.throwIfAborted();
            api.answer(s, runId, { id: toolCallId, kind: "tool", status: "resolved", claim: ticket.claim, content });
            return "settled";
        },
        loadState(s) {
            return transaction(s, "read", (_, h) => state(h));
        },
        saveState(s, version, value) {
            return transaction(s, "write", (k, h) => {
                update(s, h, version, value);
                write(k, "head", h);
                return state(h);
            });
        },
        record(s, input) {
            const { events, messages, baseVersion, state: value } = copy(input);
            const record = assemble(s, events, messages, warn);
            const { runId } = record;
            return transaction(s, "record", (k, h) => {
                const reused = !!read(k, "run:" + runId);
                const previous = !reused && h.active ? current(k, h, h.active) : undefined;
                continuation(s, "record", h, previous, h.version, runId, reused);
                if (value !== undefined)
                    update(s, h, baseVersion, value);
                write(k, "run:" + runId, record);
                h.active = runId;
                write(k, "head", h);
                return view(s, record);
            });
        },
        pending(s, runId) {
            return inRun(s, "read", runId, (_, h, r) => view(s, r));
        },
        claim(s, runId, toolCallId) {
            return inRun(s, "claim", runId, (k, _, r) => tool(s, k, r, toolCallId, "claim"));
        },
        answer(s, runId, answer, mode) {
            const reply = copy(answer);
            return inRun(s, "answer", runId, (k, _, r) => {
                const job = r.jobs.find((j) => j.id === reply.id && j.kind === reply.kind);
                check(job, "Unknown action");
                if (mode === recovery) {
                    permit(s, "reconcile", job);
                    permit(s, "present", job);
                }
                const { status, content } = reply;
                const action = turn("answer", {
                    tool: job.kind === "tool",
                    next: !!r.next,
                    same: job.answer && equal(job.answer, reply),
                    claim: job.claim && reply.claim === job.claim,
                    status: ["resolved", "cancelled", "failed", "denied", "timeout"].find((s) => s === status),
                    fields: Object.keys(reply).map((k) => ["kind", "id", "status", "content", "payload", "claim"].includes(k) ? k : "other"),
                });
                if (action === "replay")
                    return view(s, r);
                if (action === "resolve") {
                    permitResolution(s, job);
                    check(validate(copy(job), copy(reply), copy(s)) === true, "Invalid answer");
                    if (job.kind === "tool")
                        check(content == null || typeof content === "string" || Array.isArray(content), "Invalid tool content");
                }
                if (job.kind === "tool")
                    job.result = {
                        id: randomUUID(),
                        role: "tool",
                        toolCallId: job.id,
                        content: content ?? "",
                        ...(action === "resolve" ? {} : { error: status }),
                    };
                job.answer = reply;
                write(k, "run:" + runId, r);
                return view(s, r);
            });
        },
        // Only the provider adapter may access this input. A duplicate reservation
        // is distinguishable so a caller never repeats a non-idempotent POST.
        prepare(s, runId, nextRunId, expectedVersion) {
            id(nextRunId);
            return inRun(s, "continue", runId, (k, h, r) => {
                const reused = !r.next && !!read(k, "run:" + nextRunId);
                const plan = continuation(s, "prepare", h, r, expectedVersion, nextRunId, reused);
                if (!plan.fresh)
                    return { fresh: false, input: r.next };
                const messages = r.history.concat(plan.tools.map((i) => r.jobs[i].result));
                const resume = plan.resume.map(i => {
                    const { id, answer: { status, payload } } = r.jobs[i];
                    return { interruptId: id, status, ...(payload !== undefined ? { payload } : {}) };
                });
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
            if (shutdown.signal.aborted)
                return;
            shutdown.abort();
            try {
                receipts.close();
            }
            finally {
                db.close();
                secret.fill(0);
            }
        },
    };
    return api;
}
// Extensions receive only authenticated routing metadata. Provider payloads,
// credentials and private history remain inside the dispatch closure.
export function createAgentPipeline({ authorize, middleware = [], observe = () => { }, }) {
    const chain = middleware.slice();
    check(typeof authorize === "function" &&
        chain.every((fn) => typeof fn === "function"), "Invalid pipeline");
    return async function dispatch(scope, runId, execute, signal = new AbortController().signal) {
        identity(scope);
        const { ownerId, agentId, threadId, provider } = scope;
        const context = Object.freeze({
            ownerId,
            agentId,
            threadId,
            provider,
            runId: id(runId),
        });
        let dispatched = false, output;
        const guard = async () => {
            signal.throwIfAborted();
            if ((await authorize(context)) !== true)
                throw Error("Access denied");
            signal.throwIfAborted();
        };
        const notify = (status) => {
            try {
                Promise.resolve(observe(context, status)).catch(() => { });
            }
            catch { }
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
            let open = true, pending;
            try {
                await chain[i](context, () => {
                    check(open && !pending, "Repeated or late next");
                    pending = Promise.resolve().then(() => stage(i + 1));
                    pending.catch(() => { });
                    return pending;
                });
                check(pending, "Dispatch blocked");
            }
            finally {
                open = false;
                if (pending)
                    await pending;
            }
        }
        try {
            await guard();
            notify("started");
            await stage(0);
            notify("succeeded");
            return output;
        }
        catch (error) {
            notify(signal.aborted ? "cancelled" : dispatched ? "failed" : "blocked");
            throw error;
        }
    };
}
//# sourceMappingURL=agent-turns.mjs.map
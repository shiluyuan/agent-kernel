import { bindSource, validateSource } from "./event-scope.mjs";
import { policy } from "./rust-policy.mjs";
import { checked, openRuntime, spawnWorker, wire } from "./runtime/runtime-connection.mjs";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { dispatchHostTool } from "./host-tool.mjs";
import { stdioFrames } from "./worker-frames.mjs";
import { runtimeProfileOptions } from "./runtime/runtime-profile.mjs";
export class KernelCloseTimeoutError extends Error {
    constructor(lease, committed, acknowledged) {
        super("Kernel shutdown timed out; check the durable execution record");
        this.name = "KernelCloseTimeoutError";
        this.executionId = lease?.executionId;
        this.epoch = lease?.epoch;
        this.committedThrough = String(committed);
        this.acknowledgedThrough = String(acknowledged);
    }
}
/** One client owns one execution lease. commitEvent must return only after durable commit. */
export async function createKernelClient({ binary, config, runtimePool, runtimeProfile, runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision, runtimeSignal, runtimeSessionId, runtimeReplacement = false, executionMs, commitEvent, invokeTool, env = process.env, requestTimeoutMs = 20000, toolTimeoutMs, closeTimeoutMs = 20000, }) {
    if (typeof commitEvent !== "function")
        throw Error("A durable commitEvent callback is required");
    const durations = [requestTimeoutMs, closeTimeoutMs];
    if (toolTimeoutMs !== undefined)
        durations.push(toolTimeoutMs);
    checked("timeouts", durations.map(v => Number.isSafeInteger(v) ? v : null));
    const contract = wire();
    if (runtimeProfile !== undefined) {
        if ([runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision].some(v => v !== undefined))
            throw Error("Use runtimeProfile instead of individual runtime identity fields");
        ({ runtimeSpec, runtimeOwnerId, runtimeActorId, runtimeRevision } =
            runtimeProfileOptions(runtimeProfile));
    }
    const lifetime = new AbortController();
    const tools = new AbortController();
    const callbacks = new Map();
    const child = runtimePool ? await openRuntime(runtimePool, {
        binary, config, env, runtimeSpec, runtimeSessionId, runtimeOwnerId, runtimeActorId, runtimeRevision, runtimeSignal,
        runtimeReplacement, executionMs,
    }) : spawnWorker(binary, config, env);
    const pending = new Map();
    const receipts = new Map(), waiting = new Map();
    const receiptKey = (turn, id) => JSON.stringify([turn, id]);
    function settleReceipts() {
        for (const listeners of waiting.values())
            for (const resolve of listeners)
                resolve({ state: "unconfirmed" });
        waiting.clear();
    }
    async function steerAndWait(expectedTurnId, input, clientRequestId) {
        await controls.steer(expectedTurnId, input, clientRequestId);
        const key = receiptKey(expectedTurnId, clientRequestId);
        if (receipts.has(key))
            return { state: receipts.get(key) };
        if (finished || failure)
            return { state: "unconfirmed" };
        const { promise, resolve } = Promise.withResolvers();
        const listeners = waiting.get(key) ?? new Set();
        waiting.set(key, listeners);
        listeners.add(resolve);
        const timer = setTimeout(() => resolve({ state: "unconfirmed" }), requestTimeoutMs);
        try {
            return await promise;
        }
        finally {
            clearTimeout(timer);
            listeners.delete(resolve);
            if (!listeners.size)
                waiting.delete(key);
        }
    }
    let next = 0, consumed = 0n, acknowledged = 0n, chain = Promise.resolve();
    let lease, binding, starting, closePromise, watchdog, failure;
    let started = false, finished = false;
    const { promise: completion, resolve: done, reject: fail } = Promise.withResolvers();
    completion.catch(() => { });
    const exited = once(child, "close").catch(() => { });
    function interruptTransport() {
        if (child.exitCode !== null || child.signalCode !== null)
            return;
        // A logical client never sends an OS signal to a shared worker.
        if (child.abandon)
            return child.abandon();
        child.kill("SIGTERM");
        const fallback = setTimeout(() => child.kill("SIGKILL"), 5000);
        fallback.unref();
        exited.then(() => clearTimeout(fallback));
    }
    const frames = child.frames ?? stdioFrames(child);
    function check(spec) {
        if (closePromise)
            throw Error("Kernel client is closing");
        child.check?.(spec);
    }
    const fatal = (e) => {
        if (failure)
            return;
        failure = e instanceof Error ? e : Error(String(e));
        for (const r of pending.values()) {
            clearTimeout(r.timer);
            r.reject(failure);
        }
        pending.clear();
        tools.abort(failure);
        lifetime.abort(failure);
        settleReceipts();
        fail(failure);
        frames.end();
        // A failed frame on a Rust supervisor lane must release its logical lease
        // immediately.  Ending the compatibility stream alone can wait forever
        // behind a rejected write callback, leaving `close()` unable to observe
        // the lane's terminal close event.
        interruptTransport();
    };
    child.once("error", fatal);
    child.stdin?.on("error", fatal);
    function request(method, params) {
        if (failure)
            return Promise.reject(failure);
        const id = "h:" + String(++next);
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                pending.delete(id);
                reject(Error("Kernel request timed out: " + method));
            }, requestTimeoutMs);
            pending.set(id, { resolve, reject, timer });
            frames.write({ jsonrpc: "2.0", id, method, params }).catch(fatal);
        });
    }
    const owns = v => lease && lease.executionId === v.executionId && lease.epoch === v.epoch;
    function receive(frame) {
        if (frame.jsonrpc !== "2.0")
            throw Error("Invalid worker frame");
        if (frame.method === "runtime.event") {
            const event = frame.params;
            if (!owns(event))
                throw Error("Unexpected worker lease");
            const seq = validateSource(event, binding);
            // A store callback can mutate its input. Pin only terminal facts and
            // steering receipts before crossing that boundary, never clone deltas.
            const terminal = event.type === "run.closed" && structuredClone(event);
            const receipt = event.type === "input.receipt" && structuredClone(event.data);
            if (terminal)
                tools.abort();
            chain = chain
                .then(async () => {
                if (failure)
                    return;
                const next = policy().event_sequence(seq, consumed, false);
                if (!next)
                    throw Error("Gap in runtime event stream");
                // Call the store even on replay. It must compare content for an existing source key.
                await commitEvent(event, lifetime.signal);
                if (failure)
                    return;
                if (next === 2)
                    consumed = seq;
                await request("events.ack", { ...lease, through: String(consumed) });
                acknowledged = consumed;
                if (receipt) {
                    const key = receiptKey(receipt.nativeTurnId, receipt.clientRequestId);
                    receipts.set(key, receipt.state);
                    for (const resolve of waiting.get(key) ?? [])
                        resolve({ state: receipt.state });
                }
                if (terminal && !finished) {
                    finished = true;
                    settleReceipts();
                    done(terminal);
                }
            })
                .catch(fatal);
            return;
        }
        if (frame.method === "host.tool.cancelled") {
            const p = frame.params;
            if (!p || !owns(p))
                throw Error("Unexpected tool cancellation lease");
            const active = callbacks.get(p.requestId);
            if (!active)
                return; // Already settled locally.
            if (active.callId !== p.callId)
                throw Error("Unexpected tool cancellation target");
            active.controller.abort();
            return;
        }
        if (frame.method === "host.tool.invoke") {
            if (callbacks.has(frame.id))
                throw Error("Duplicate active callback");
            const controller = new AbortController();
            callbacks.set(frame.id, { controller, callId: frame.params?.callId });
            void dispatchHostTool(frame, {
                signal: AbortSignal.any([tools.signal, controller.signal]),
                owns,
                invokeTool,
                toolTimeoutMs,
                writeLine: frames.writeLine,
            }).finally(() => callbacks.delete(frame.id)).catch(fatal);
            return;
        }
        const r = pending.get(frame.id);
        if (!r)
            return;
        clearTimeout(r.timer);
        pending.delete(frame.id);
        if (frame.error) {
            const e = Error(frame.error.message);
            e.kind = frame.error.data?.kind;
            r.reject(e);
        }
        else
            r.resolve(frame.result);
    }
    frames.read(receive).then(() => {
        if (!closePromise || pending.size)
            throw Error("Kernel exited before shutdown completed");
    }).catch(fatal);
    if (!child.hostInitialized) {
        try {
            const [hello, legacy] = contract.initialize;
            await request("kernel.initialize", hello).catch(error => {
                if (error.kind !== "invalid_params")
                    throw error;
                return request("kernel.initialize", legacy);
            });
        }
        catch (e) {
            fatal(e);
            // Preserve the request deadline even if a failed worker ignores EOF.
            // The pool still owns the worker slot until the OS confirms exit.
            interruptTransport();
            throw e;
        }
    }
    // The wire contract is public. Model inputs, credentials and identifiers
    // are bound locally only after the exact worker method has been selected.
    const controls = {};
    for (const [name, [method, scope, fields, fallback]] of Object.entries(contract.calls)) {
        controls[name] = (...args) => {
            if (scope === "query")
                return request(method, args[0]);
            const params = scope === "scope" ? { ...args.shift() } : scope === "plain" ? {} : { ...lease };
            if (args[0] === undefined)
                args[0] = fallback;
            fields.forEach((field, i) => { params[field] = args[i]; });
            if (scope === "command" && params.clientRequestId === undefined)
                params.clientRequestId = randomUUID();
            return request(method, params);
        };
    }
    return {
        pid: child.pid, completion, ...controls, steerAndWait,
        async cancel(...args) {
            const reply = await controls.cancel(...args);
            tools.abort();
            return reply;
        },
        async preview(spec) {
            check(spec);
            return request("run.preview", spec);
        },
        async start(spec) {
            check(spec);
            binding = bindSource(binding, spec);
            lease = { executionId: binding.executionId, epoch: binding.epoch };
            // Rust enforces the execution deadline. An unresponsive worker may
            // never emit run.closed, so bound the wait outside that process too.
            if (child.executionMs && !watchdog) {
                watchdog = setTimeout(() => {
                    fatal(Error("Kernel execution deadline exceeded without completion"));
                    interruptTransport();
                }, child.executionMs + 12000);
                watchdog.unref();
                const clear = () => clearTimeout(watchdog);
                completion.then(clear, clear);
                exited.then(clear);
            }
            starting = request("run.start", spec);
            const ack = await starting;
            started = true;
            return ack;
        },
        close() {
            if (closePromise)
                return closePromise;
            let timer;
            const deadline = new Promise((_, reject) => {
                timer = setTimeout(() => {
                    const error = new KernelCloseTimeoutError(lease, consumed, acknowledged);
                    fatal(error);
                    interruptTransport();
                    reject(error);
                }, closeTimeoutMs);
            });
            const shutdown = async () => {
                try {
                    // A start already written to the worker may still be awaiting its receipt.
                    await starting?.catch(() => { });
                    if (started && !finished && !failure) {
                        await controls.cancel("session");
                        await completion;
                    }
                    await chain;
                    if (!failure)
                        await request("kernel.shutdown", {});
                }
                finally {
                    frames.end();
                    await exited;
                    if (!failure && child.abandon && !child.hostClosed && child.exitCode !== 0)
                        throw Error("Kernel channel closed without acknowledgement");
                }
            };
            closePromise = Promise.race([deadline, shutdown()]).finally(() => clearTimeout(timer));
            tools.abort();
            return closePromise;
        },
    };
}
//# sourceMappingURL=client.mjs.map
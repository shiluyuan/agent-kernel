// Rust-owned Runtime Supervisor facade.
//
// The supervisor owns Worker processes, multiplexed channels and lifecycle.
// This module only adapts its stdio RPC to the historical KernelClient child
// shape so existing clients can migrate without changing their event contract.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { resolve, join } from "node:path";
import { readFileSync } from "node:fs";
import { connect, preflight } from "./runtime-connection.mjs";
const FRAME_LIMIT = 2 * 1024 * 1024;
const validId = (value) => typeof value === "string" && value.length > 0 && value.length <= 512;
class SupervisorTransport extends EventEmitter {
    constructor(distribution, options = {}) {
        super();
        this.distribution = distribution;
        this.options = options;
        this.pending = new Map();
        this.channels = new Map();
        this.workers = new Map();
        // Multiple sessions can enter admission at the same time. Keep one
        // registration promise per immutable worker profile so concurrent opens
        // cannot spawn and replace the same Rust Worker twice.
        this.workerRegistrations = new Map();
        this.lastStats = null;
        this.admitted = new Set();
        this.workerPids = new Set();
        this.queueStats = { waited: 0, totalWaitMs: 0, maxWaitMs: 0, timeouts: 0, overflows: 0 };
        this.admissionPending = 0;
        this.statsRefresh = null;
        this.sequence = 0;
        this.closed = false;
        this.closing = false;
        this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
        // `pool` is the historical per-profile Worker transport.  A fixed
        // kernel-server route can request the full Rust scheduler instead.  The
        // launch mode is part of the Worker profile so a process can never be
        // reused with different scheduling semantics.
        this.workerMode = options.workerMode ?? "pool";
        this.workerLimits = options.workerLimits;
        this.snapshotConfig = options.snapshotConfig === true;
        this.fixedConfigDigest = undefined;
        this.configDigests = new Map();
        const env = options.env ?? process.env;
        const args = [
            "runtime", "--stdio",
            "--max-sessions", String(options.maxSessions ?? 1024),
            "--max-active", String(options.maxActive ?? 32),
        ];
        if (options.idleMs !== undefined)
            args.push("--idle-ms", String(options.idleMs));
        if (options.db && options.db !== ":memory:")
            args.push("--db", resolve(options.db));
        const hostBinary = options.hostBinary ?? join(resolve(distribution), "bin", "agent-kernel-host");
        const child = spawn(hostBinary, args, {
            env, stdio: ["pipe", "pipe", "inherit"], windowsHide: true,
        });
        this.child = child;
        let buffer = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", chunk => {
            buffer += chunk;
            for (;;) {
                const at = buffer.indexOf("\n");
                if (at < 0)
                    break;
                const line = buffer.slice(0, at).trim();
                buffer = buffer.slice(at + 1);
                if (line)
                    this.receive(line);
            }
            if (Buffer.byteLength(buffer, "utf8") > FRAME_LIMIT)
                this.fail(Error("RUNTIME_SUPERVISOR_FRAME_LIMIT"));
        });
        child.once("error", error => this.fail(error));
        child.once("close", (code, signal) => {
            if (!this.closed)
                this.fail(Object.assign(Error(`RUNTIME_SUPERVISOR_EXITED:${code ?? signal ?? "unknown"}`), { code: "RUNTIME_SUPERVISOR_EXITED" }));
            this.closed = true;
            this.emit("close", code, signal);
        });
    }
    receive(line) {
        let frame;
        try {
            frame = JSON.parse(line);
        }
        catch {
            return this.fail(Error("RUNTIME_SUPERVISOR_INVALID_FRAME"));
        }
        if (validId(frame?.id)) {
            const item = this.pending.get(frame.id);
            if (!item)
                return;
            this.pending.delete(frame.id);
            if (frame.error)
                item.reject(Object.assign(Error(frame.error.code || "RUNTIME_SUPERVISOR_ERROR"), { code: frame.error.code }));
            else
                item.resolve(frame.result ?? {});
            return;
        }
        if (!validId(frame?.channel))
            return;
        const channel = this.channels.get(frame.channel);
        if (!channel)
            return;
        const event = frame.frame?.method === "runtime.event" ? frame.frame.params : null;
        if (event?.type === "run.input_accepted")
            this.admitted.add(frame.channel);
        if (event?.type === "runtime.process_bound" && event.data?.pid != null)
            this.workerPids.add(String(event.data.pid));
        if (event?.type === "run.closed") {
            const admission = event.data?.admission;
            const wasActive = this.admitted.has(frame.channel);
            if (admission && typeof admission === "object") {
                const waitMs = Number(admission.waitMs ?? 0);
                if (waitMs > 0) {
                    this.queueStats.waited++;
                    this.queueStats.totalWaitMs += waitMs;
                    this.queueStats.maxWaitMs = Math.max(this.queueStats.maxWaitMs, waitMs);
                }
                if (admission.reason === "timeout")
                    this.queueStats.timeouts++;
                if (admission.reason === "overflow")
                    this.queueStats.overflows++;
            }
            else if (!wasActive && event.data?.reason !== "backpressure") {
                const waitMs = Math.max(0, Math.round(performance.now() - (channel.openedAt ?? performance.now())));
                this.queueStats.waited++;
                this.queueStats.totalWaitMs += waitMs;
                this.queueStats.maxWaitMs = Math.max(this.queueStats.maxWaitMs, waitMs);
            }
            this.admitted.delete(frame.channel);
        }
        if (frame.closed) {
            // EOF is a terminal ownership signal from Rust. Remove the lane before
            // notifying the client so synchronous stats and a concurrent shutdown
            // cannot retain a dead channel until the caller happens to flush stdin.
            this.channels.delete(frame.channel);
            channel.exitCode = 0;
            channel.signalCode = null;
            // Rust has already confirmed this logical lane. The compatibility
            // client must not try to signal a channel whose Host entry is gone
            // while it performs its final shutdown bookkeeping.
            channel.abandon = undefined;
            channel.hostClosed = true;
            channel.acknowledgeShutdown?.();
            if (channel.shutdownId)
                channel.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: channel.shutdownId, result: {} }) + "\n");
            if (!channel.closeNotified) {
                channel.closeNotified = true;
                channel.stdout.end();
                channel.emit("close", 0, null);
            }
            return;
        }
        if (frame.frame) {
            channel.acknowledgeShutdown?.(frame.frame);
            channel.stdout.write(JSON.stringify(frame.frame) + "\n");
        }
    }
    fail(error) {
        if (this.closed)
            return;
        this.closed = true;
        this.closing = true;
        for (const item of this.pending.values())
            item.reject(error);
        this.pending.clear();
        for (const channel of this.channels.values()) {
            channel.stdout.destroy(error);
            channel.emit("close", 1, null);
        }
        this.channels.clear();
        this.admitted.clear();
        this.workerPids.clear();
        // The Host owns every registered Worker. Once its transport is gone none
        // of those profile entries can be reused safely.
        this.workers.clear();
        this.workerRegistrations.clear();
        // EventEmitter treats an unhandled `error` event as a process crash. A
        // failed supervisor already rejects every pending request, so only emit
        // the diagnostic when a consumer explicitly subscribed to it.
        if (this.listenerCount("error"))
            this.emit("error", error);
    }
    request(method, params = {}) {
        if (this.closed)
            return Promise.reject(Error("RUNTIME_SUPERVISOR_CLOSED"));
        const id = `supervisor-${++this.sequence}-${randomUUID()}`;
        const envelope = Object.keys(params).length ? { id, method, params } : { id, method };
        const line = JSON.stringify(envelope) + "\n";
        if (Buffer.byteLength(line) > FRAME_LIMIT)
            return Promise.reject(Error("RUNTIME_SUPERVISOR_FRAME_LIMIT"));
        return new Promise((resolveResult, rejectResult) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                rejectResult(Object.assign(Error(`Runtime supervisor request timed out: ${method}`), {
                    code: "RUNTIME_SUPERVISOR_TIMEOUT",
                }));
            }, this.requestTimeoutMs);
            timer.unref?.();
            this.pending.set(id, {
                resolve: value => { clearTimeout(timer); resolveResult(value); },
                reject: error => { clearTimeout(timer); rejectResult(error); },
            });
            try {
                this.child.stdin.write(line);
            }
            catch (error) {
                this.pending.delete(id);
                rejectResult(error);
            }
        });
    }
    attach(channelId, handleId, executionMs) {
        const stdout = new PassThrough();
        // A supervisor crash can destroy every attached lane with the original
        // error. Keep that transport failure on the client promise instead of
        // letting an unhandled stream error terminate the host process.
        stdout.on("error", () => { });
        const events = new EventEmitter();
        let buffer = "";
        let queue = Promise.resolve();
        let shutdownId;
        let resolveShutdown;
        const shutdownAck = new Promise(resolve => { resolveShutdown = resolve; });
        const stdin = new Writable({
            decodeStrings: false,
            write: (chunk, _encoding, done) => {
                buffer += String(chunk);
                const lines = [];
                for (;;) {
                    const at = buffer.indexOf("\n");
                    if (at < 0)
                        break;
                    const line = buffer.slice(0, at);
                    buffer = buffer.slice(at + 1);
                    if (line.trim())
                        lines.push(line);
                }
                queue = queue.then(async () => {
                    for (const line of lines) {
                        const frame = JSON.parse(line);
                        if (frame.method === "run.start")
                            channel.started = true;
                        if (frame.method === "kernel.shutdown") {
                            shutdownId = frame.id;
                            channel.shutdownId = frame.id;
                        }
                        if (frame.method === "run.start" && !channel.runStarted) {
                            channel.runStarted = true;
                            if (!this.snapshotConfig && channel.configPath && channel.configDigest) {
                                let current;
                                try {
                                    current = createHash("sha256").update(readFileSync(channel.configPath)).digest("hex");
                                }
                                catch {
                                    throw Object.assign(Error("RUNTIME_CONFIG_UNAVAILABLE"), { code: "RUNTIME_CONFIG_UNAVAILABLE" });
                                }
                                if (current !== channel.configDigest)
                                    throw Object.assign(Error("RUNTIME_CONFIG_CHANGED"), { code: "RUNTIME_CONFIG_CHANGED" });
                            }
                        }
                        if (channel.hostClosed) {
                            if (frame.method === "kernel.shutdown")
                                stdout.write(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: {} }) + "\n");
                            continue;
                        }
                        await this.request("channelFrame", { channelId, frame }).catch(error => {
                            if (channel.hostClosed || error?.code === "RUNTIME_UNKNOWN_CHANNEL")
                                return;
                            throw error;
                        });
                    }
                }).then(() => done(), done);
            },
            final: done => queue.then(async () => {
                channel.closeRequested = true;
                if (shutdownId) {
                    await Promise.race([
                        shutdownAck,
                        new Promise(resolve => setTimeout(resolve, this.requestTimeoutMs)),
                    ]);
                }
                if (!channel.hostClosed)
                    await this.request("channelClose", { channelId }).catch(() => { });
                this.channels.delete(channelId);
                // The explicit close RPC is the supervisor's acknowledgement. Mark
                // the compatibility child clean before ending the stream so callers
                // do not mistake the normal channel teardown for a crashed Worker.
                channel.exitCode = 0;
                channel.signalCode = null;
                if (!channel.closeNotified) {
                    channel.closeNotified = true;
                    stdout.end();
                    events.emit("close", 0, null);
                }
                done();
            }, done),
        });
        const channel = {
            stdin, stdout, events, handleId, executionMs, pid: this.child.pid,
            openedAt: performance.now(),
            once: (event, listener) => events.once(event, listener),
            on: (event, listener) => events.on(event, listener),
            emit: (event, ...args) => events.emit(event, ...args),
            abandon: () => {
                void this.request("channelClose", { channelId }).catch(() => { });
                // The lane is terminal from the caller's perspective as soon as the
                // transport is abandoned. Remove it from synchronous stats now. The
                // Host close RPC still releases the Rust lease and is intentionally
                // allowed to finish after this local bookkeeping step.
                this.channels.delete(channelId);
                this.admitted.delete(channelId);
                stdin.destroy();
                stdout.destroy();
                events.emit("close", 1, "SIGTERM");
            },
            kill: () => channel.abandon(),
            // The Host owns the physical process. A logical lane starts with a
            // clean status and is marked failed only when abandon() is explicit.
            exitCode: null,
            signalCode: null,
            hostInitialized: true,
            started: false,
        };
        channel.acknowledgeShutdown = frame => {
            if (!frame || (shutdownId && frame?.id === shutdownId && !frame.method))
                resolveShutdown();
        };
        this.channels.set(channelId, channel);
        return channel;
    }
    async open(request) {
        const owner = request.runtimeOwnerId ?? request.runtimeSpec?.ownerId ?? "default";
        const actor = request.runtimeActorId ?? request.runtimeSpec?.actorId ?? "default";
        const session = request.runtimeSpec?.sessionId ?? request.runtimeSessionId ?? "default";
        const generation = request.runtimeReplacement ? randomUUID() : "stable";
        const profile = await this.ensureWorker(request);
        if (request.runtimeSignal?.aborted)
            throw Object.assign(Error("RUNTIME_CANCELLED"), { code: "RUNTIME_CANCELLED" });
        const admissionId = randomUUID();
        const cancelAdmission = () => {
            void this.request("cancelOpen", { admissionId }).catch(() => { });
        };
        request.runtimeSignal?.addEventListener("abort", cancelAdmission, { once: true });
        try {
            // Rust owns the stable partition digest. Node only supplies opaque
            // identity facts and forwards the returned scope/actor to admission.
            const partition = await this.request("partition", {
                owner, actor, session, generation, profile,
            });
            if (request.runtimeSignal?.aborted)
                throw Object.assign(Error("RUNTIME_CANCELLED"), { code: "RUNTIME_CANCELLED" });
            this.admissionPending++;
            let opened;
            try {
                // KernelServer allocates a private Host partition per client, while the
                // product chooses the public sessionId on the first run.start. Keep the
                // private partition identity out of the server route fence so a server
                // client can bind that public session without widening its backend,
                // workspace or capability route.
                const route = this.workerMode === "server" && request.runtimeSessionId !== undefined && request.runtimeSpec
                    ? Object.fromEntries(Object.entries(request.runtimeSpec).filter(([key]) => key !== "sessionId"))
                    : request.runtimeSpec;
                opened = await this.request("open", {
                    admissionId,
                    owner: partition.owner, scope: partition.scope, actor: partition.actor, profile,
                    route,
                });
            }
            finally {
                this.admissionPending--;
            }
            try {
                if (request.runtimeSignal?.aborted)
                    throw Object.assign(Error("RUNTIME_CANCELLED"), { code: "RUNTIME_CANCELLED" });
                await this.request("ready", { handleId: opened.handleId });
                if (request.runtimeSignal?.aborted)
                    throw Object.assign(Error("RUNTIME_CANCELLED"), { code: "RUNTIME_CANCELLED" });
                const channel = await this.request("channelOpen", { handleId: opened.handleId });
                const attached = this.attach(channel.channelId, opened.handleId, request.executionMs);
                attached.configPath = resolve(request.config);
                try {
                    attached.configDigest = createHash("sha256").update(readFileSync(attached.configPath)).digest("hex");
                }
                catch {
                    attached.configDigest = undefined;
                }
                return attached;
            }
            catch (error) {
                if (error?.code === "RUNTIME_WORKER_UNAVAILABLE")
                    this.forgetWorker(profile);
                await this.request("release", { handleId: opened.handleId }).catch(() => { });
                throw error;
            }
        }
        finally {
            request.runtimeSignal?.removeEventListener("abort", cancelAdmission);
        }
    }
    forgetWorker(profile) {
        for (const [routeKey, value] of this.workers)
            if (value === profile)
                this.workers.delete(routeKey);
    }
    async ensureWorker(request) {
        if (!request.binary || !request.config)
            throw Object.assign(Error("RUNTIME_WORKER_ROUTE_REQUIRED"), { code: "RUNTIME_WORKER_ROUTE_REQUIRED" });
        const env = request.env ?? {};
        const binary = resolve(request.binary);
        const config = resolve(request.config);
        // Rust remains the sole owner of the Worker profile algorithm. This
        // content digest only invalidates Node's registration cache when a
        // trusted config path is replaced in place.
        let configDigest;
        try {
            configDigest = createHash("sha256").update(readFileSync(config)).digest("hex");
        }
        catch {
            throw Object.assign(Error("RUNTIME_CONFIG_UNAVAILABLE"), { code: "RUNTIME_CONFIG_UNAVAILABLE" });
        }
        // A server with snapshotConfig pins its trusted configuration at first
        // registration. Later turns must keep using that Worker even if the file
        // is replaced, otherwise a half-written config could start a second
        // process with different permissions.
        if (this.workerMode === "server") {
            if (this.snapshotConfig) {
                this.fixedConfigDigest ??= configDigest;
                configDigest = this.fixedConfigDigest;
            }
            else {
                const previousDigest = this.configDigests.get(config);
                if (previousDigest && previousDigest !== configDigest) {
                    throw Object.assign(Error("RUNTIME_CONFIG_CHANGED"), { code: "RUNTIME_CONFIG_CHANGED" });
                }
            }
            this.configDigests.set(config, configDigest);
        }
        const routeKey = JSON.stringify([
            binary, config, configDigest, Object.entries(env).sort(),
            this.workerMode, this.workerLimits ?? null,
        ]);
        const known = this.workers.get(routeKey);
        if (known)
            return known;
        let registration = this.workerRegistrations.get(routeKey);
        if (!registration) {
            registration = this.request("registerWorker", {
                binary, config, env,
                mode: this.workerMode,
                ...(this.workerLimits && { limits: this.workerLimits }),
            }).then(result => {
                const profile = result?.profile;
                if (!validId(profile))
                    throw Object.assign(Error("RUNTIME_SUPERVISOR_INVALID_PROFILE"), {
                        code: "RUNTIME_SUPERVISOR_INVALID_PROFILE",
                    });
                this.workers.set(routeKey, profile);
                return profile;
            }).finally(() => {
                this.workerRegistrations.delete(routeKey);
            });
            this.workerRegistrations.set(routeKey, registration);
        }
        // Do not retire a previous profile while a RuntimeManager replacement is
        // still in its admission phase. Rust's idle reaper will drain the old
        // process after its active channels release, preserving the two-phase
        // switch guarantee for the current conversation.
        return await registration;
    }
    async preview(request) {
        await this.ensureWorker(request);
        if (request.runtimeSignal?.aborted)
            throw Object.assign(Error("RUNTIME_CANCELLED"), { code: "RUNTIME_CANCELLED" });
        return () => {
            if (this.closed || this.closing)
                throw Object.assign(Error("RUNTIME_CLOSED"), { code: "RUNTIME_CLOSED" });
        };
    }
    statsSnapshot() {
        // Keep the synchronous legacy facade backed by Rust's authoritative
        // counters. A caller can poll this method while Rust is processing an
        // admission, so refresh in the background and return the last complete
        // snapshot without making Node own any scheduling state.
        if (!this.closed && !this.statsRefresh) {
            this.statsRefresh = this.request("stats")
                .then(value => { this.lastStats = value; })
                .catch(() => { })
                .finally(() => { this.statsRefresh = null; });
        }
        if (this.closed) {
            return {
                backend: "rust-supervisor",
                workers: 0,
                active: 0,
                pending: 0,
                idle: 0,
                retiring: 0,
                draining: true,
                closed: true,
                queue: { ...this.queueStats },
            };
        }
        // `RuntimeManager.stats()` is intentionally synchronous for the Node
        // facade. Keep a live local snapshot between asynchronous
        // Rust `stats` RPC calls so callers do not see an all-zero supervisor
        // while channels are already admitted. Rust remains authoritative for
        // durable counters once a stats response has arrived.
        const snapshot = this.lastStats ? { ...this.lastStats } : {};
        snapshot.backend ??= "rust-supervisor";
        const server = this.workerMode === "server";
        const inner = server && snapshot.queue && typeof snapshot.queue === "object"
            && snapshot.workers !== undefined;
        if (inner) {
            // The server worker reports scheduler slots, which are distinct from
            // the number of open transport channels. Keep Rust's counters as the
            // authority once an async stats response has arrived. Falling back to
            // channel counts here made a queued run look active merely because its
            // logical client had already been opened.
            // `run.input_accepted` and `run.closed` are delivered on the same
            // transport as the stats facade. Use that local ownership set for the
            // synchronous view so a new burst is visible before the next Rust stats
            // reply, and a completed burst is cleared immediately.
            snapshot.active = server ? this.admitted.size : Number(snapshot.active ?? 0);
            // A server channel is the local admission record. Rust's async stats
            // reply can be one poll behind a cancellation, so derive pending from
            // opens and channels that have started but are still waiting for the
            // worker. The worker counters remain authoritative for active work.
            if (server) {
                const waiting = [...this.channels.entries()]
                    .filter(([id, channel]) => channel.started && !this.admitted.has(id))
                    .length;
                // Local admission state is the synchronous lifecycle boundary. Rust
                // may answer `stats` one poll behind a cancellation, so a stale
                // pending counter must not keep a released lane visible.
                snapshot.pending = this.admissionPending + waiting;
            }
            else {
                snapshot.pending = Number(snapshot.pending ?? 0);
            }
            snapshot.workers = Number(snapshot.workers ?? 0);
            snapshot.launched = Math.max(Number(snapshot.launched ?? 0), this.workerPids.size);
            snapshot.idle = Number(snapshot.idle ?? Math.max(0, snapshot.workers - snapshot.active));
            snapshot.retiring = Number(snapshot.retiring ?? 0);
            snapshot.draining = Boolean(snapshot.draining ?? false);
            snapshot.queue = {
                ...snapshot.queue,
                waited: Math.max(Number(snapshot.queue.waited ?? 0), this.queueStats.waited),
                totalWaitMs: Math.max(Number(snapshot.queue.totalWaitMs ?? 0), this.queueStats.totalWaitMs),
                maxWaitMs: Math.max(Number(snapshot.queue.maxWaitMs ?? 0), this.queueStats.maxWaitMs),
                timeouts: Math.max(Number(snapshot.queue.timeouts ?? 0), this.queueStats.timeouts),
                overflows: Math.max(Number(snapshot.queue.overflows ?? 0), this.queueStats.overflows),
            };
            return snapshot;
        }
        snapshot.workers = server ? this.workerPids.size : this.workers.size;
        // Before the first asynchronous Rust stats reply, report logical Host
        // leases and in-flight admissions. A queued open has no channel yet, so
        // using event ownership here would make an already-reserved lease look
        // idle until its first run.input_accepted event.
        const waitingChannels = server
            ? [...this.channels.entries()].filter(([id, channel]) => channel.started && !this.admitted.has(id)).length
            : 0;
        snapshot.active = server ? Math.max(0, this.channels.size - waitingChannels) : this.channels.size;
        snapshot.pending = server ? this.admissionPending + waitingChannels : this.pending.size;
        if (server) {
            snapshot.activeSlots = snapshot.active;
            snapshot.pendingSlots = snapshot.pending;
            snapshot.queue = { ...this.queueStats };
        }
        return snapshot;
    }
    async stats() {
        this.lastStats = await this.request("stats");
        return this.statsSnapshot();
    }
    async drain() {
        return this.request("drain");
    }
    async close() {
        if (this.closed || this.closing)
            return;
        this.closing = true;
        // Attach the exit fence before asking Rust to close. The Host can exit
        // while the close RPC is in flight, and a listener installed afterwards
        // would leave this promise unresolved forever.
        const exited = new Promise(resolveResult => {
            if (this.child.exitCode !== null || this.child.signalCode !== null)
                resolveResult();
            else
                this.child.once("close", resolveResult);
        });
        await this.request("close").catch(() => { });
        this.closed = true;
        if (this.child.exitCode === null && this.child.signalCode === null)
            this.child.kill();
        await exited;
    }
}
export function createRuntimeSupervisorPool(options = {}) {
    let transport;
    let closing;
    const get = () => transport ??= new SupervisorTransport(options.distribution ?? options.kernelDir ?? ".", options);
    return Object.freeze({
        async [connect](request) { return get().open(request); },
        async [preflight](request) { return get().preview(request); },
        async open(request) { return get().open(request); },
        async stats() {
            return get().stats();
        },
        async drain() {
            if (!transport)
                return;
            return get().drain();
        },
        statsSnapshot() { return transport?.statsSnapshot() ?? { backend: "rust-supervisor", workers: 0, active: 0, pending: 0 }; },
        async close() {
            // Closing an unused pool must not start a Host process just to shut it
            // down again. This matters for manager rollback and failed admission.
            if (!transport)
                return;
            if (!closing)
                closing = transport.close();
            return closing;
        },
    });
}
//# sourceMappingURL=runtime-supervisor.mjs.map
// Rust-owned server facade backed by the Rust server scheduler.
//
// The product host owns durable callbacks and tools. Rust owns the physical
// Worker, engine admission, queueing, channel lifecycle and shutdown. Keeping
// this boundary in the Host keeps product callbacks outside the scheduler.
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { wire } from "./runtime-connection.mjs";
import { configuration, error, workerExecutionMs } from "./runtime-pool.mjs";
import { createRuntimeSupervisorPool } from "./runtime-supervisor.mjs";
import { serverChannelReserve, serverLimits } from "./protocol.generated.mjs";
function hostBinaryFor(binary, explicit) {
    const candidates = [
        explicit,
        process.env.AGENT_KERNEL_HOST,
        join(dirname(resolve(binary)), "agent-kernel-host"),
        join(dirname(dirname(resolve(binary))), "bin", "agent-kernel-host"),
        join(process.cwd(), "crates/agent-kernel-host/target/release/agent-kernel-host"),
    ].filter(Boolean).map(value => resolve(value));
    return candidates.find(existsSync) ?? candidates[0];
}
function rustStats(value) {
    const stats = value && typeof value === "object" ? structuredClone(value) : {};
    const active = Number(stats.activeSlots ?? stats.active ?? 0);
    const pending = Number(stats.pendingSlots ?? stats.pending ?? 0);
    const workers = Number(stats.workers ?? 0);
    return {
        ...stats,
        active,
        pending,
        workers,
        idle: Number(stats.idle ?? Math.max(0, workers - active)),
        retiring: Number(stats.retiring ?? 0),
        draining: Boolean(stats.draining ?? stats.closed),
        queue: {
            waited: Number(stats.queue?.waited ?? 0),
            totalWaitMs: Number(stats.queue?.totalWaitMs ?? 0),
            maxWaitMs: Number(stats.queue?.maxWaitMs ?? 0),
            timeouts: Number(stats.queue?.timeouts ?? 0),
            overflows: Number(stats.queue?.overflows ?? 0),
        },
    };
}
export function kernelServer(createClient, { binary, config, env = {}, sessionOnly = false, hostBinary, ...options }) {
    if (!binary || !config || typeof sessionOnly !== "boolean")
        throw TypeError("Expected a kernel binary, configuration and optional sessionOnly flag");
    const path = resolve(config);
    const bin = resolve(binary);
    const { channels } = configuration(options, true);
    const seconds = JSON.parse(readFileSync(path, "utf8")).timeoutSeconds;
    const executionMs = workerExecutionMs(seconds, "Invalid timeoutSeconds");
    const limits = Object.fromEntries(Object.entries(serverLimits)
        .map(([name, rule]) => [name, options[name] ?? rule.default])
        .filter(([, value]) => value !== null));
    if (sessionOnly)
        limits.sessionOnly = true;
    const host = hostBinaryFor(bin, hostBinary);
    if (!existsSync(host))
        throw Object.assign(Error("Rust Host Supervisor binary is required for createKernelServer"), { code: "RUNTIME_SUPERVISOR_UNAVAILABLE" });
    // The inner Rust server owns maxActive/maxPending and engine groups. The
    // outer Host only needs enough slots for every accepted and queued channel,
    // plus its short-lived management reserve.
    const supervisor = createRuntimeSupervisorPool({
        hostBinary: host,
        distribution: dirname(dirname(host)),
        maxSessions: Math.max(1024, channels + serverChannelReserve),
        maxActive: channels + serverChannelReserve,
        idleMs: limits.idleMs,
        workerMode: "server",
        snapshotConfig: true,
        workerLimits: limits,
    });
    const sessions = new Set();
    let closing;
    const service = {
        async stats() {
            if (closing && !sessions.size)
                throw error("RUNTIME_CLOSED");
            return rustStats(await supervisor.stats());
        },
        async createClient(input) {
            const clientOptions = { ...input };
            if (Object.keys(clientOptions).some(key => !wire().clientFields.includes(key)))
                throw TypeError("A server client cannot override its trusted route");
            if (closing)
                throw error("RUNTIME_CLOSED");
            const client = await createClient({
                ...clientOptions,
                binary: bin,
                config: path,
                env: { ...env },
                executionMs,
                runtimePool: supervisor,
                runtimeSpec: {
                    sessionStrategy: "shared",
                },
                runtimeSessionId: randomUUID(),
                runtimeOwnerId: "kernel-server",
                runtimeActorId: "kernel-server",
            });
            sessions.add(client);
            const close = client.close.bind(client);
            client.close = async () => {
                sessions.delete(client);
                return close();
            };
            return client;
        },
        close() {
            if (closing)
                return closing;
            closing = (async () => {
                await supervisor.drain();
                // Drain rejects queued work while active clients keep their channels.
                // Product code remains responsible for closing those clients after
                // it has persisted their terminal events.
                for (const client of [...sessions]) {
                    await client.completion?.catch(() => { });
                    while (sessions.has(client))
                        await new Promise(resolveWait => setTimeout(resolveWait, 5));
                }
                await supervisor.close();
            })();
            return closing;
        },
    };
    return Object.freeze(service);
}
//# sourceMappingURL=kernel-server.mjs.map
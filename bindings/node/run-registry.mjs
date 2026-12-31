// Thin Node facade for the Rust Host Run Registry. It intentionally contains
// transport and validation only. Lifecycle truth remains in Rust.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream as openReadStream } from "node:fs";
import { resolve } from "node:path";
import { FRAME_LIMIT, readWorkerFrames } from "./worker-frames.mjs";
export class RunRegistryError extends Error {
    constructor(code) {
        super(code);
        this.name = "RunRegistryError";
        this.code = code;
    }
}
const checkId = (value, label) => {
    if (typeof value !== "string" || value.length === 0 || value.length > 512)
        throw new TypeError(`${label} must be a non-empty string`);
    return value;
};
const withRevision = (input, revision) => ({
    ...input,
    runtimeRevision: checkId(input.runtimeRevision ?? revision, "runtimeRevision"),
});
async function digest(path) {
    const hash = createHash("sha256");
    for await (const chunk of openReadStream(path))
        hash.update(chunk);
    return hash.digest("hex");
}
export async function createRunRegistry({ binary = process.env.AGENT_KERNEL_HOST || "agent-kernel-host", db = ":memory:", maxSessions, maxActive, idleMs, sha256, } = {}) {
    const command = binary;
    if (sha256 !== undefined && (await digest(resolve(command))) !== sha256.toLowerCase())
        throw new RunRegistryError("HOST_DIGEST_MISMATCH");
    const args = ["runtime", "--stdio", "--db", db];
    for (const [flag, value] of [["--max-sessions", maxSessions], ["--max-active", maxActive], ["--idle-ms", idleMs]])
        if (value !== undefined)
            args.push(flag, String(value));
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    const pending = new Map();
    let next = 0;
    let closed = false;
    const exit = new Promise((resolveExit) => child.once("close", resolveExit));
    const fail = (code) => {
        if (closed)
            return;
        closed = true;
        for (const item of pending.values())
            item.reject(new RunRegistryError(code));
        pending.clear();
    };
    child.once("error", (error) => fail(error.code === "ENOENT" ? "HOST_BINARY_NOT_FOUND" : "HOST_SPAWN_FAILED"));
    child.stdin.on("error", () => fail("DISCONNECTED"));
    const reader = readWorkerFrames(child.stdout, (frame) => {
        const item = pending.get(frame.id);
        if (!item)
            return;
        pending.delete(frame.id);
        if (frame.error)
            item.reject(new RunRegistryError(frame.error.code || "HOST_ERROR"));
        else
            item.resolve(frame.result);
    }).catch(() => fail("PROTOCOL_ERROR"));
    const request = (method, params = {}) => {
        if (closed)
            return Promise.reject(new RunRegistryError("CLIENT_CLOSED"));
        const id = `run:${++next}`;
        const frame = JSON.stringify({ id, method, params });
        if (Buffer.byteLength(frame) > FRAME_LIMIT)
            return Promise.reject(new RunRegistryError("FRAME_TOO_LARGE"));
        const promise = Promise.withResolvers();
        pending.set(id, promise);
        child.stdin.write(`${frame}\n`, (error) => {
            if (error) {
                pending.delete(id);
                promise.reject(new RunRegistryError("DISCONNECTED"));
            }
        });
        return promise.promise;
    };
    const close = async () => {
        if (!closed) {
            fail("CLIENT_CLOSED");
            child.stdin.end();
            // The runtime registry has no in-flight callback work after the caller
            // closes. Terminate the private transport immediately so a Host task
            // waiting on an idle worker cannot hold the SDK process open.
            child.kill("SIGKILL");
        }
        await Promise.race([exit, new Promise((resolveExit) => setTimeout(resolveExit, 500))]);
        if (child.exitCode === null)
            child.kill("SIGKILL");
        // The reader is intentionally detached after the child is terminated. A
        // stream that was blocked in an incomplete frame must never delay close.
        void reader.catch(() => { });
    };
    const call = (method, params) => request(method, params);
    return {
        request,
        close,
        createRun: (input) => call("run.create", input),
        spawnRun: (input) => call("run.spawn", input),
        joinRuns: (input) => call("run.join", input),
        getRun: (runId) => call("run.get", { runId: checkId(runId, "runId") }),
        listRuns: (filter = {}) => call("run.list", filter),
        admitRun: (input) => call("run.admit", input),
        startRun: (input) => call("run.start", input),
        recoverRun: (input) => call("run.recover", input),
        pauseRun: (input) => call("run.pause", input),
        resumeRun: (input) => call("run.resume", input),
        cancelRun: (input) => call("run.cancel", input),
        closeRun: (input) => call("run.close", input),
        bindLane: (input) => call("run.bind_lane", input),
        appendLaneEvent: (input) => call("run.event.append", input),
        nextLaneEvent: (input) => call("run.event.next", input),
        ackLaneEvent: (input) => call("run.event.ack", input),
        closeLane: (input) => call("run.lane.close", input),
        createContextSnapshot: (input) => call("context.snapshot.create", input),
        forkContextSnapshot: (input) => call("context.snapshot.fork", input),
        mergeContextSnapshot: (input) => call("context.snapshot.merge", input),
        reconcileContextSnapshot: (input) => call("context.snapshot.reconcile", input),
        acquireWorkspaceLease: (input) => call("workspace.lease.acquire", input),
        releaseWorkspaceLease: (input) => call("workspace.lease.release", input),
    };
}
export async function createBotRuntime(options = {}) {
    const registry = await createRunRegistry(options);
    const active = new Set();
    return {
        registry,
        async start(input) {
            const created = await registry.createRun(input);
            const initial = created.run ?? created;
            const admitted = await registry.admitRun({ runId: initial.runId, runtimeRevision: initial.runtimeRevision });
            const started = await registry.startRun({ runId: initial.runId, runtimeRevision: initial.runtimeRevision });
            const run = started.run ?? admitted.run ?? initial;
            const handle = {
                run,
                async *events(after = 0, { follow = false, intervalMs = 250, signal } = {}) {
                    let cursor = after;
                    for (;;) {
                        if (signal?.aborted)
                            return;
                        const page = await registry.nextLaneEvent({ laneId: run.laneId, runtimeRevision: run.runtimeRevision, after: cursor, limit: 100 });
                        const events = page.events ?? [];
                        for (const event of events) {
                            cursor = event.sequence;
                            yield event;
                        }
                        if (!follow && events.length === 0)
                            return;
                        if (follow && events.length === 0) {
                            const current = await registry.getRun(run.runId);
                            const state = current.run?.state ?? current.state;
                            if (["completed", "failed", "cancelled", "interrupted", "closed"].includes(state))
                                return;
                            await new Promise((resolve) => setTimeout(resolve, Math.max(10, intervalMs)));
                        }
                    }
                },
                spawn: (input) => registry.spawnRun({ ...input, parentRunId: run.runId, tenantId: input.tenantId ?? run.tenantId, rootRunId: input.rootRunId ?? run.rootRunId }),
                join: (strategy = "all") => registry.joinRuns({ parentRunId: run.runId, strategy }),
                ack: (sequence) => registry.ackLaneEvent({ laneId: run.laneId, runtimeRevision: run.runtimeRevision, sequence }),
                appendEvent: (payload) => registry.appendLaneEvent({ laneId: run.laneId, runtimeRevision: run.runtimeRevision, payload }),
                cancel: () => registry.cancelRun(withRevision({ runId: run.runId }, run.runtimeRevision)),
                pause: () => registry.pauseRun(withRevision({ runId: run.runId }, run.runtimeRevision)),
                resume: () => registry.resumeRun(withRevision({ runId: run.runId }, run.runtimeRevision)),
                recover: (reason) => registry.recoverRun(withRevision({ runId: run.runId, ...(reason ? { reason } : {}) }, run.runtimeRevision)),
                async close() {
                    try {
                        await registry.cancelRun(withRevision({ runId: run.runId }, run.runtimeRevision));
                    }
                    catch { }
                    try {
                        await registry.closeRun(withRevision({ runId: run.runId }, run.runtimeRevision));
                    }
                    catch { }
                    active.delete(handle);
                    return registry.closeLane({ laneId: run.laneId, runtimeRevision: run.runtimeRevision });
                },
            };
            active.add(handle);
            return handle;
        },
        async close() {
            await Promise.allSettled([...active].map((run) => run.close()));
            await registry.close();
        },
    };
}
//# sourceMappingURL=run-registry.mjs.map
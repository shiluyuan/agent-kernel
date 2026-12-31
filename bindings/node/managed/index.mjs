// Thin managed-host/1 stdio boundary. Scheduling, admission and recovery
// remain in Rust. No Worker RPC or provider-specific events are exposed.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { resolve } from "node:path";
import { runStatuses, serviceErrorCodes } from "./wire.generated.mjs";
import { FRAME_LIMIT, stdioFrames } from "../worker-frames.mjs";
import { isRecord } from "../runtime-connection.mjs";
import { decide } from "../rust-policy.mjs";
export class HostError extends Error {
    constructor(code, cursor) {
        super(code);
        this.name = "HostError";
        this.code = code;
        this.cursor = cursor;
    }
}
const cursor = value => Number.isSafeInteger(value) && value >= 0;
function protocol(valid, after) {
    if (!valid)
        throw new HostError("PROTOCOL_ERROR", after);
}
function encode(frame) {
    const line = JSON.stringify(frame);
    if (Buffer.byteLength(line) > FRAME_LIMIT)
        throw new HostError("FRAME_TOO_LARGE");
    return line;
}
async function connect(root, options, handlers) {
    const { db, deployment, sha256 } = options;
    let command = options.binary || process.env.AGENT_KERNEL_HOST || "agent-kernel-host";
    if (sha256 !== undefined) {
        // With a pin, always launch the same explicit path we verified.
        command = resolve(command);
        const hash = createHash("sha256");
        try {
            for await (const chunk of createReadStream(command))
                hash.update(chunk);
        }
        catch {
            throw new HostError("HOST_BINARY_NOT_FOUND");
        }
        if (hash.digest("hex") !== sha256.toLowerCase())
            throw new HostError("HOST_DIGEST_MISMATCH");
    }
    const args = ["serve", resolve(root), "--stdio"];
    if (db !== undefined)
        args.push("--db", db === ":memory:" ? db : resolve(db));
    if (deployment !== undefined)
        args.push("--deployment", resolve(deployment));
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "ignore"] });
    const channel = stdioFrames(child);
    const pending = new Map(), invoked = new Set();
    const controller = new AbortController();
    let closed, closing, ready = false, next = 0, callbacks = 0;
    const exited = new Promise((resolveExit) => child.once("close", resolveExit));
    function fail(code) {
        if (closed)
            return;
        closed = code;
        controller.abort();
        for (const item of pending.values())
            item.reject(new HostError(code));
        pending.clear();
        if (!child.stdin.destroyed)
            channel.end();
    }
    function close() {
        if (!closing) {
            fail("CLIENT_CLOSED");
            // Allow the Host to drain its own private workers and SQLite writer.
            const timer = setTimeout(() => child.kill("SIGKILL"), 35000);
            timer.unref();
            closing = exited.finally(() => clearTimeout(timer));
        }
        return closing;
    }
    async function request(method, params) {
        if (closed)
            throw new HostError(closed);
        if (pending.size >= 64 || child.stdin.writableLength > 4 * FRAME_LIMIT)
            throw new HostError("CLIENT_BUSY");
        const id = "js:" + ++next;
        const line = encode({ id, method, params });
        const reply = Promise.withResolvers();
        pending.set(id, reply);
        channel.writeLine(line).catch(() => fail("DISCONNECTED"));
        return reply.promise;
    }
    async function invoke(id, { kind, name, arguments: args }) {
        let payload;
        try {
            const result = await handlers.get(kind).get(name)?.(args, { signal: controller.signal });
            if (result === undefined)
                throw new HostError("INVALID_RESULT");
            payload = encode({ id, result });
        }
        catch {
            payload = encode({ id, error: { code: "CALLBACK_FAILED" } });
        }
        if (!closed)
            await channel.writeLine(payload);
    }
    function receive(frame) {
        const { id, method, params } = frame;
        protocol(typeof id === "string" && id && id.length <= 128);
        if ("method" in frame) {
            const shape = method === "invoke" && /^host:[a-zA-Z0-9-]+$/.test(id) &&
                Object.keys(frame).length === 3 && isRecord(params) && isRecord(params.arguments) &&
                Object.keys(params).length === 3 && handlers.has(params.kind) && typeof params.name === "string";
            protocol(decide("node", "managedCallback", [ready, shape, invoked.has(id), invoked.size, callbacks]));
            invoked.add(id);
            callbacks++;
            // A callback may issue an RPC itself, so never await it on the reader.
            invoke(id, params).catch(() => fail("DISCONNECTED")).finally(() => { callbacks--; });
            return;
        }
        const item = pending.get(id);
        if (!item)
            return;
        protocol(Object.keys(frame).length === 2 && ("result" in frame) !== ("error" in frame));
        if ("error" in frame) {
            protocol(serviceErrorCodes.includes(frame.error?.code));
            item.reject(new HostError(frame.error.code));
        }
        else {
            protocol(isRecord(frame.result));
            item.resolve(frame.result);
        }
        pending.delete(id);
    }
    child.once("error", (error) => fail(error.code === "ENOENT" ? "HOST_BINARY_NOT_FOUND" : "HOST_SPAWN_FAILED"));
    child.stdin.on("error", () => fail("DISCONNECTED"));
    channel.read(receive).then(() => fail("DISCONNECTED"), () => fail("PROTOCOL_ERROR"));
    const timer = setTimeout(() => fail("INITIALIZATION_TIMEOUT"), 15000);
    try {
        const hello = await request("initialize", {
            version: 1,
            tools: [...handlers.get("tool").keys()].sort(),
            hooks: [...handlers.get("hook").keys()].sort(),
        });
        if (hello.version !== 1)
            throw new HostError("UNSUPPORTED_VERSION");
        protocol(typeof hello.appDigest === "string" && /^[0-9a-f]{64}$/.test(hello.appDigest) &&
            Array.isArray(hello.features));
        ready = true;
        return { request, close, digest: hello.appDigest, signal: controller.signal };
    }
    catch (error) {
        await close();
        throw error;
    }
    finally {
        clearTimeout(timer);
    }
}
class Run {
    #connection;
    #handle;
    #detach;
    #cursor;
    constructor(connection, sessionId, handle, signal) {
        protocol(cursor(handle.cursor) && typeof handle.created === "boolean" &&
            typeof sessionId === "string" && handle.sessionId === sessionId &&
            typeof handle.runId === "string" && handle.runId);
        this.#connection = connection;
        this.#handle = Object.freeze(handle);
        this.#cursor = handle.cursor;
        if (signal) {
            const cancel = () => this.cancel().catch(() => { });
            signal.addEventListener("abort", cancel, { once: true, signal: connection.signal });
            this.#detach = () => signal.removeEventListener("abort", cancel);
            if (signal.aborted)
                cancel();
        }
    }
    get sessionId() { return this.#handle.sessionId; }
    get runId() { return this.#handle.runId; }
    get created() { return this.#handle.created; }
    get cursor() { return this.#cursor; }
    async #request(method, params = {}) {
        try {
            return await this.#connection.request(method, { run: this.#handle, ...params });
        }
        catch (error) {
            if (error instanceof HostError)
                error.cursor = this.#cursor;
            throw error;
        }
    }
    async *events(after = this.#handle.cursor) {
        if (!cursor(after))
            throw new RangeError("Invalid event cursor");
        this.#cursor = Math.max(this.#cursor, after);
        for (;;) {
            const { events, cursor: next, done } = await this.#request("watch", { after });
            // Project only matching sequences. Cap projection even for a malformed peer.
            const rows = Array.isArray(events) && events.slice(0, 65).map(event => event?.runId === this.runId && event.sessionId === this.sessionId && event.version === 1 &&
                typeof event.type === "string" && isRecord(event.data) && cursor(event.sequence)
                ? event.sequence : null);
            const count = decide("node", "managedWatch", [after, cursor(next) ? next : null,
                typeof done === "boolean" ? done : null, rows]);
            for (let i = 0; i < count; i++) {
                this.#cursor = Math.max(this.#cursor, events[i].sequence);
                yield events[i];
            }
            protocol(count !== null && count === events.length, this.#cursor);
            if (done)
                break;
            after = next;
        }
        this.#detach?.();
    }
    async result() {
        const receipt = await this.#request("result");
        protocol(receipt.runId === this.runId && runStatuses.includes(receipt.status) &&
            typeof receipt.text === "string" && cursor(receipt.cursor), this.#cursor);
        this.#detach?.();
        return receipt;
    }
    control(action, commandId = randomUUID()) {
        return this.#request("control", { action, commandId });
    }
    cancel(commandId) {
        return this.control({ type: "cancel" }, commandId);
    }
}
export class AgentApp {
    #connection;
    constructor(connection) { this.#connection = connection; }
    static builder(root, options = {}) {
        const config = { ...options };
        const tools = new Map(), hooks = new Map();
        const bind = entries => (name, callback) => {
            if (typeof name !== "string" || !name || entries.has(name) || typeof callback !== "function")
                throw new TypeError("Expected a unique handler name and function");
            entries.set(name, callback);
            return builder;
        };
        const builder = {
            tool: bind(tools),
            hook: bind(hooks),
            async build() {
                const handlers = new Map([["tool", new Map(tools)], ["hook", new Map(hooks)]]);
                return new AgentApp(await connect(root, config, handlers));
            },
        };
        return builder;
    }
    static load(root, options = {}) { return this.builder(root, options).build(); }
    get appDigest() { return this.#connection.digest; }
    preview() { return this.#connection.request("preview", {}); }
    check() { return this.preview(); }
    async start(sessionId, { requestId, input, signal }) {
        signal?.throwIfAborted();
        const handle = await this.#connection.request("open", { sessionId, requestId, input });
        return new Run(this.#connection, sessionId, handle, signal);
    }
    resume(sessionId, runId) {
        return new Run(this.#connection, sessionId, { sessionId, runId, cursor: 0, created: false });
    }
    async quickstart(input, { signal } = {}) {
        const run = await this.start(randomUUID(), { requestId: randomUUID(), input, signal });
        return run.result();
    }
    close() { return this.#connection.close(); }
}
//# sourceMappingURL=index.mjs.map
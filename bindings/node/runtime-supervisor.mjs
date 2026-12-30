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
const validId = value => typeof value === "string" && value.length > 0 && value.length <= 512;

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
    this.sequence = 0;
    this.closed = false;
    this.closing = false;
    this.requestTimeoutMs = options.requestTimeoutMs ?? 20_000;
    const env = options.env ?? process.env;
    const args = [
      "runtime", "--stdio",
      "--max-sessions", String(options.maxSessions ?? 1024),
      "--max-active", String(options.maxActive ?? 32),
    ];
    if (options.idleMs !== undefined) args.push("--idle-ms", String(options.idleMs));
    if (options.db && options.db !== ":memory:") args.push("--db", resolve(options.db));
    const hostBinary = options.hostBinary ?? join(resolve(distribution), "bin", "agent-kernel-host");
    const child = spawn(hostBinary, args, {
      env, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    this.child = child;
    let buffer = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      buffer += chunk;
      for (;;) {
        const at = buffer.indexOf("\n");
        if (at < 0) break;
        const line = buffer.slice(0, at).trim();
        buffer = buffer.slice(at + 1);
        if (line) this.receive(line);
      }
      if (Buffer.byteLength(buffer, "utf8") > FRAME_LIMIT)
        this.fail(Error("RUNTIME_SUPERVISOR_FRAME_LIMIT"));
    });
    child.once("error", error => this.fail(error));
    child.once("close", (code, signal) => {
      if (!this.closed) this.fail(Object.assign(
        Error(`RUNTIME_SUPERVISOR_EXITED:${code ?? signal ?? "unknown"}`),
        { code: "RUNTIME_SUPERVISOR_EXITED" },
      ));
      this.closed = true;
      this.emit("close", code, signal);
    });
  }

  receive(line) {
    let frame;
    try { frame = JSON.parse(line); } catch { return this.fail(Error("RUNTIME_SUPERVISOR_INVALID_FRAME")); }
    if (validId(frame?.id)) {
      const item = this.pending.get(frame.id);
      if (!item) return;
      this.pending.delete(frame.id);
      if (frame.error) item.reject(Object.assign(Error(frame.error.code || "RUNTIME_SUPERVISOR_ERROR"), { code: frame.error.code }));
      else item.resolve(frame.result ?? {});
      return;
    }
    if (!validId(frame?.channel)) return;
    const channel = this.channels.get(frame.channel);
    if (!channel) return;
    if (frame.closed) {
      // EOF is a terminal ownership signal from Rust. Remove the lane before
      // notifying the client so synchronous stats and a concurrent shutdown
      // cannot retain a dead channel until the caller happens to flush stdin.
      this.channels.delete(frame.channel);
      channel.exitCode = 0;
      channel.signalCode = null;
      channel.stdout.end();
      channel.emit("close", 0, null);
      return;
    }
    if (frame.frame) channel.stdout.write(JSON.stringify(frame.frame) + "\n");
  }

  fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.closing = true;
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    for (const channel of this.channels.values()) {
      channel.stdout.destroy(error);
      channel.emit("close", 1, null);
    }
    this.channels.clear();
    // The Host owns every registered Worker. Once its transport is gone none
    // of those profile entries can be reused safely.
    this.workers.clear();
    this.workerRegistrations.clear();
    // EventEmitter treats an unhandled `error` event as a process crash. A
    // failed supervisor already rejects every pending request, so only emit
    // the diagnostic when a consumer explicitly subscribed to it.
    if (this.listenerCount("error")) this.emit("error", error);
  }

  request(method, params = {}) {
    if (this.closed) return Promise.reject(Error("RUNTIME_SUPERVISOR_CLOSED"));
    const id = `supervisor-${++this.sequence}-${randomUUID()}`;
    const envelope = Object.keys(params).length ? { id, method, params } : { id, method };
    const line = JSON.stringify(envelope) + "\n";
    if (Buffer.byteLength(line) > FRAME_LIMIT) return Promise.reject(Error("RUNTIME_SUPERVISOR_FRAME_LIMIT"));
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
      try { this.child.stdin.write(line); }
      catch (error) { this.pending.delete(id); rejectResult(error); }
    });
  }

  attach(channelId, handleId, executionMs) {
    const stdout = new PassThrough();
    // A supervisor crash can destroy every attached lane with the original
    // error. Keep that transport failure on the client promise instead of
    // letting an unhandled stream error terminate the host process.
    stdout.on("error", () => {});
    const events = new EventEmitter();
    let buffer = "";
    let queue = Promise.resolve();
    const stdin = new Writable({
      decodeStrings: false,
      write: (chunk, _encoding, done) => {
        buffer += String(chunk);
        const lines = [];
        for (;;) {
          const at = buffer.indexOf("\n");
          if (at < 0) break;
          const line = buffer.slice(0, at);
          buffer = buffer.slice(at + 1);
          if (line.trim()) lines.push(line);
        }
        queue = queue.then(async () => {
          for (const line of lines) {
            const frame = JSON.parse(line);
            await this.request("channelFrame", { channelId, frame });
          }
        }).then(() => done(), done);
      },
      final: done => queue.then(async () => {
        await this.request("channelClose", { channelId }).catch(() => {});
        this.channels.delete(channelId);
        stdout.end();
        events.emit("close", 0, null);
        done();
      }, done),
    });
    const channel = {
      stdin, stdout, events, handleId, executionMs,
      once: (...args) => events.once(...args),
      on: (...args) => events.on(...args),
      emit: (...args) => events.emit(...args),
      abandon: () => {
        void this.request("channelClose", { channelId }).catch(() => {});
        stdin.destroy();
        stdout.destroy();
        events.emit("close", 1, "SIGTERM");
      },
      kill: () => channel.abandon(),
      exitCode: null,
      signalCode: null,
      hostInitialized: true,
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
    // Rust owns the stable partition digest. Node only supplies opaque
    // identity facts and forwards the returned scope/actor to admission.
    const partition = await this.request("partition", {
      owner, actor, session, generation, profile,
    });
    const opened = await this.request("open", {
      scope: partition.scope, actor: partition.actor, profile,
    });
    try {
      await this.request("ready", { handleId: opened.handleId });
      const channel = await this.request("channelOpen", { handleId: opened.handleId });
      return this.attach(channel.channelId, opened.handleId, request.executionMs);
    } catch (error) {
      if (error?.code === "RUNTIME_WORKER_UNAVAILABLE") this.forgetWorker(profile);
      await this.request("release", { handleId: opened.handleId }).catch(() => {});
      throw error;
    }
  }

  forgetWorker(profile) {
    for (const [routeKey, value] of this.workers)
      if (value === profile) this.workers.delete(routeKey);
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
    try { configDigest = createHash("sha256").update(readFileSync(config)).digest("hex"); }
    catch { throw Object.assign(Error("RUNTIME_CONFIG_UNAVAILABLE"), { code: "RUNTIME_CONFIG_UNAVAILABLE" }); }
    const routeKey = JSON.stringify([binary, config, configDigest, Object.entries(env).sort()]);
    const known = this.workers.get(routeKey);
    if (known) return known;
    let registration = this.workerRegistrations.get(routeKey);
    if (!registration) {
      registration = this.request("registerWorker", {
        binary, config, env,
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
    // `RuntimeManager.stats()` is intentionally synchronous for compatibility
    // with the legacy pool. Keep a live local snapshot between asynchronous
    // Rust `stats` RPC calls so callers do not see an all-zero supervisor
    // while channels are already admitted. Rust remains authoritative for
    // durable counters once a stats response has arrived.
    const snapshot = this.lastStats ? { ...this.lastStats } : {};
    snapshot.backend ??= "rust-supervisor";
    snapshot.workers = this.workers.size;
    snapshot.active = this.channels.size;
    snapshot.pending = this.pending.size;
    return snapshot;
  }

  async close() {
    if (this.closed || this.closing) return;
    this.closing = true;
    await this.request("close").catch(() => {});
    this.closed = true;
    this.child.kill();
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
      const current = await get().request("stats");
      get().lastStats = current;
      return current;
    },
    statsSnapshot() { return transport?.statsSnapshot() ?? { backend: "rust-supervisor", workers: 0, active: 0, pending: 0 }; },
    async close() {
      // Closing an unused pool must not start a Host process just to shut it
      // down again. This matters for manager rollback and failed admission.
      if (!transport) return;
      if (!closing) closing = transport.close();
      return closing;
    },
  });
}

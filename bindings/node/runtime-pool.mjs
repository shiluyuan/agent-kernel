// A pool belongs to a trusted server, never the browser. Rust validates the
// resolved launch profile again and owns native child groups and cancellation.
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { decide } from "./rust-policy.mjs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { hashCanonical } from "./canonical-json.mjs";
import { runtimeBinding } from "./runtime-binding.mjs";
import { checked, connect, controller, preflight, wire, spawnWorker, identifier } from "./runtime-connection.mjs";
import { frameTransport, readWorkerFrames } from "./worker-frames.mjs";
import { executionTimeoutSeconds, serverLimits } from "./protocol.generated.mjs";

export function error(code, message = code) {
  return Object.assign(new Error(message), { code });
}
export function workerExecutionMs(value, message = "Invalid runtime pool limit") {
  const { min, max, default: fallback } = executionTimeoutSeconds;
  const seconds = value ?? fallback;
  if (!Number.isSafeInteger(seconds) || seconds < min || seconds > max) throw RangeError(message);
  return seconds * 1000;
}

export function configuration(options, server = false) {
  const values = {};
  const keys = server ? Object.keys(options) : [...Object.keys(serverLimits), "maxPerOwner"];
  for (const key of keys) {
    if (server && !Object.hasOwn(serverLimits, key)) throw TypeError("Unknown server option " + key);
    if (!server && key === "idleRssMiB") continue;
    const value = options[key];
    if (value !== undefined) values[key] = Number.isSafeInteger(value) ? value : null;
  }
  return checked(server ? "server" : "pool", values, RangeError);
}

const identity = value => identifier(value, "Missing runtime identity");
const hash = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => hash(JSON.stringify(value));
const entries = (obj) =>
  Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
// Keep unknown route fields, but never walk a per-turn transcript.
function stableSpec(spec) {
  const stable = Object.create(null);
  for (const key of Object.keys(spec ?? {}))
    if (key === "contextPlan" && spec[key]) {
      const { actorId, bindingRevision } = spec[key];
      stable[key] = { actorId, bindingRevision };
    } else if (!wire().turnFields.includes(key)) stable[key] = spec[key];
  return stable;
}

function projection({ sessionId, ...route }, share) {
  return hashCanonical([share ? null : identity(sessionId), route]);
}

async function describe(request, step) {
  const {
    binary,
    config,
    runtimeOwnerId: owner,
    runtimeActorId: actor,
    runtimeRevision: revision,
    runtimeSpec,
    runtimeSignal: signal,
    runtimeReplacement: replacement = false,
  } = request;
  identity(owner);
  if (actor != null) identity(actor);
  if (revision != null) identity(revision);
  // Snapshot nested route fields before the first await. Callers can change
  // their own spec while admission waits for configuration or capacity.
  const spec = structuredClone(stableSpec(runtimeSpec));
  const session = identity(spec.sessionId);
  const engine = identity(spec.backend);
  const env = { ...(request.env ?? process.env) };
  const path = resolve(config);
  const bin = resolve(binary);
  const raw = await readFile(path);
  let cfg, binding;
  try {
    cfg = JSON.parse(raw);
    binding = runtimeBinding(cfg, spec);
  } catch {
    throw Error("Invalid kernel configuration");
  }
  const { mode, capacity } = step("route", [
    engine, binding.policy?.extensionRegistry != null, binding.steering,
  ]);
  const full = projection(spec, false);
  const configHash = hash(raw);
  const key = digest([
    owner,
    actor,
    revision,
    bin,
    path,
    configHash,
    entries(env),
    mode === "shared" ? projection(spec, true) : full,
  ]);
  return {
    keys: [mode, digest(owner), digest([owner, session]), key],
    configHash, mode, signal, engine, env, path, bin, capacity,
    executionMs: workerExecutionMs(cfg.timeoutSeconds),
    replacement: replacement === true,
    check(spec) {
      if (projection(stableSpec(spec), false) !== full)
        throw error("RUNTIME_SCOPE_MISMATCH");
    },
  };
}

// One virtual child per v1 client. No session ever owns the physical worker's
// kill switch. Only the pool can stop it, after all leases have drained.
export function createMultiplexWorker(
  route,
  onChange,
  onExit,
  argv = ["serve", "--stdio", "--config", route.path, "--pool", route.mode, "--capacity", String(route.capacity)],
) {
  const child = spawnWorker(route.bin, route.path, route.env, argv);
  const channels = new Map();
  function control(channel, command) {
    child.stdin.write(JSON.stringify({ channel, ...command }) + "\n", e => {
      if (e) transportLost();
    });
  }
  // Management reads are coalesced, time bounded and never consume a lane.
  let reading;
  function finishRead(failure, stats) {
    if (!reading) return;
    clearTimeout(reading.timer);
    if (failure) reading.reject(failure);
    else reading.resolve(stats);
    reading = undefined;
  }
  function stats() {
    if (lifecycle?.stopping) return Promise.reject(error("RUNTIME_CLOSED"));
    if (!reading) {
      const channel = randomUUID();
      const timer = setTimeout(() => finishRead(error("RUNTIME_STATS_TIMEOUT")), 5000);
      reading = { ...Promise.withResolvers(), timer, channel };
      control(channel, { stats: true });
    }
    return reading.promise;
  }
  // Rust plans the complete drain and escalation sequence. The adapter owns
  // one timer and the process handles. No process frame crosses into policy.
  let lifecycle, timer;
  function transition(event) {
    lifecycle = decide("manager", "worker", [
      lifecycle?.worker, event, channels.size, route.executionMs,
    ]);
    const { drain, eof, signal, delay, changed } = lifecycle.effects;
    if (delay !== null || event === "exit") clearTimeout(timer);
    if (delay !== null)
      timer = setTimeout(() => transition("timeout"), delay).unref();
    if (drain) control(randomUUID(), { drain });
    if (eof) {
      finishRead(error("RUNTIME_CLOSED"));
      child.stdin.end();
    }
    if (signal && child.exitCode === null && child.signalCode === null) child.kill(signal);
    if (changed) onChange();
  }
  function disconnect(channel, confirmed) {
    const lane = channels.get(channel);
    if (!lane) return;
    channels.delete(channel);
    lane.receive = undefined;
    lane.exitCode = confirmed ? 0 : 1;
    lane.emit("close");
    transition("disconnect");
    onChange();
  }
  const transportLost = () => transition("lost");
  const retire = () => transition("retire");
  child.on("error", transportLost);
  child.stdin.on("error", transportLost);
  child.once("close", (code) => {
    transition("exit");
    finishRead(error("RUNTIME_CLOSED"));
    for (const channel of channels.keys()) disconnect(channel, false);
    onExit(code);
  });
  readWorkerFrames(child.stdout, (packet) => {
    if (packet.retire === true) retire();
    if (reading && packet.channel === reading.channel && packet.stats)
      return finishRead(null, packet.stats);
    if (typeof packet.channel !== "string" && packet.retire !== true)
      throw Error("A pooled worker with the matching protocol is required");
    const lane = channels.get(packet.channel);
    if (!lane) return;
    if (packet.closed === true) return disconnect(packet.channel, true);
    if (!packet.frame) throw Error("Invalid channel response");
    lane.receive?.(packet.frame);
  }).then(transportLost, transportLost);
  return {
    retire,
    stats,
    drain: () => transition("drain"),
    get retired() {
      return !!lifecycle?.retired;
    },
    get size() {
      return channels.size;
    },
    open(request) {
      const channel = randomUUID();
      const lane = new EventEmitter();
      let sent = false,
        started = false,
        ending = false;
      function end() {
        if (!channels.has(channel) || ending) return;
        ending = true;
        if (!sent) return disconnect(channel, true);
        control(channel, { close: true });
      }
      // Each lane may have only one physical write in flight. Queue complete
      // immutable lines, and send close only after the last write callback.
      const input = new Writable({
        decodeStrings: false,
        write(line, enc, done) {
          if (ending || !channels.has(channel))
            return done(Error("Runtime channel closed"));
          sent = true;
          child.stdin.write(line, done);
        },
        final(done) {
          end();
          done();
        },
      });
      input.on("error", end);
      Object.assign(lane, {
        pid: child.pid,
        exitCode: null,
        signalCode: null,
        abandon() {
          if (!channels.has(channel)) return;
          // A close request may already be outstanding. Detach this client
          // without waiting for its reply. The slot keeps its affinities
          // until physical exit, so the session cannot migrate prematurely.
          transition("quarantine");
          end();
          disconnect(channel, false);
        },
        check: request.check,
        frames: frameTransport({
          input,
          channel,
          reportAdmission: route.reportAdmission,
          onStart() {
            if (started) return;
            started = true;
            transition("firstStart");
          },
          read(receive) {
            return new Promise((resolve, reject) => {
              if (!channels.has(channel)) return resolve();
              lane.once("close", resolve);
              // A malformed v1 event fails only this lease. Never throw
              // through the physical reader and retire healthy siblings.
              lane.receive = (frame) => {
                try {
                  receive(frame);
                } catch (e) {
                  lane.receive = undefined;
                  reject(e);
                }
              };
            });
          },
        }),
      });
      channels.set(channel, lane);
      return lane;
    },
  };
}

export function createRuntimePool(options = {}) {
  const step = controller("manager", "pool.");
  const config = configuration(options);
  const modes = Object.entries(options.modes ?? {}).map(([engine, mode]) =>
    [engine, typeof mode === "string" ? mode : null]);
  step("init", [config, modes]);
  const slots = new Map(), pending = new Map();
  const now = () => Math.trunc(performance.now());
  let closing, scheduled = false, timer;

  function changed() {
    if (closing && !slots.size) closing.resolve();
    if (closing || scheduled) return;
    scheduled = true;
    queueMicrotask(schedule);
  }

  function verifyRevision(route) {
    // The configuration may have been replaced while the request was queued.
    // Hosts must still keep each revision immutable for the worker's lifetime.
    let current;
    try { current = hash(readFileSync(route.path)); } catch { /* fail closed */ }
    if (current !== route.configHash) throw error("RUNTIME_CONFIG_CHANGED");
  }

  function launch(id, route) {
    verifyRevision(route);
    const exit = (code) => {
      step("exit", [id, code === 0]);
      slots.delete(id);
      changed();
    };
    let worker;
    if (route.mode === "ephemeral") {
      const child = spawnWorker(route.bin, route.path, route.env);
      child.once("close", exit);
      worker = {
        retired: true, size: 1, retire() {},
        open: () => Object.assign(child, { check: route.check }),
      };
    } else {
      worker = createMultiplexWorker(route, () => {
        if (worker.retired) step("retire", id);
        changed();
      }, exit);
    }
    step("launched", [id, route.engine, route.mode]);
    slots.set(id, worker);
    return worker;
  }

  function schedule() {
    scheduled = false;
    if (closing) return;
    clearTimeout(timer);
    for (;;) {
      const { ticket, slot, launch: fresh, retiring, retire, reason, waitMs, delay } = step("poll", now());
      if (delay !== undefined) {
        if (delay !== null) {
          timer = setTimeout(schedule, delay);
          if (!pending.size) timer.unref();
        }
        return;
      }
      if (retire) {
        slots.get(retire).retire();
        continue;
      }
      const job = pending.get(ticket);
      if (reason) {
        job.settle(Object.assign(error("RUNTIME_BUSY"), { reason, waitMs }));
        continue;
      }
      try {
        const worker = fresh ? launch(slot, job.route) : slots.get(slot);
        const lane = worker.open(job.route);
        lane.executionMs = job.route.executionMs;
        lane.once("close", () => {
          step("release", [ticket, now()]);
          changed();
        });
        if (retiring) worker.retire();
        if (!fresh) step("reused");
        job.settle(null, lane);
      } catch (e) {
        step("release", [ticket, now()]);
        if (slots.has(slot)) slots.get(slot).retire();
        else step("exit", [slot, false]);
        job.settle(e);
      }
    }
  }

  async function prepare(request) {
    if (closing) throw error("RUNTIME_CLOSED");
    const route = await describe(request, step);
    if (closing) throw error("RUNTIME_CLOSED");
    return route;
  }

  return Object.freeze({
    async [preflight](request) {
      const route = await prepare(request);
      route.check(request.spec);
      return () => {
        if (closing) throw error("RUNTIME_CLOSED");
        verifyRevision(route);
        step("preflight", [now(), ...route.keys]);
      };
    },
    async [connect](request) {
      const route = await prepare(request);
      if (route.signal?.aborted) throw error("RUNTIME_CANCELLED");
      // A Harness switch is admitted in two phases. Keep the old channel
      // alive while a fresh, isolated Worker proves process binding and input
      // acceptance. The temporary child is deliberately outside the shared
      // scheduler so maxWorkers=1 cannot deadlock a replacement behind the
      // generation it is replacing. KernelClient.close() still owns its
      // complete lifecycle and closes the child on success or rollback.
      if (route.replacement) {
        if (config.init?.[3] === 0)
          throw Object.assign(error("RUNTIME_BUSY"), { reason: "overflow", waitMs: 0 });
        verifyRevision(route);
        const child = spawnWorker(route.bin, route.path, route.env);
        child.once("error", () => {});
        return Object.assign(child, { check: route.check, executionMs: route.executionMs });
      }
      const { promise, resolve, reject } = Promise.withResolvers();
      const ticket = step("submit", [now(), ...route.keys]);
      function settle(e, lane) {
        pending.delete(ticket);
        route.signal?.removeEventListener("abort", abort);
        if (e) reject(e);
        else resolve(lane);
      }
      function abort() {
        step("cancel", [ticket, now()]);
        settle(error("RUNTIME_CANCELLED"));
        changed();
      }
      pending.set(ticket, { route, settle });
      try {
        route.signal?.addEventListener("abort", abort, { once: true });
      } catch (error) {
        step("cancel", [ticket, now()]);
        pending.delete(ticket);
        throw error;
      }
      schedule();
      return promise;
    },
    stats: () => step("stats"),
    close() {
      if (closing) return closing.promise;
      closing = Promise.withResolvers();
      clearTimeout(timer);
      step("drain", now());
      for (const job of pending.values()) job.settle(error("RUNTIME_CLOSED"));
      for (const worker of slots.values()) worker.retire();
      changed();
      return closing.promise;
    },
  });
}

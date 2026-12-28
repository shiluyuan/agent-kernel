// A pool belongs to a trusted server, never the browser. Rust validates the
// resolved launch profile again and owns native child groups and cancellation.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { newPolicy } from "./rust-policy.mjs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { hashCanonical } from "./canonical-json.mjs";
import { runtimeBinding } from "./runtime-binding.mjs";
import { connect, preflight } from "./runtime-connection.mjs";
import { frameTransport, readWorkerFrames } from "./worker-frames.mjs";
import { drivers, executionTimeoutSeconds, serverLimits } from "./protocol.generated.mjs";

export function error(code) {
  return Object.assign(new Error(code), { code });
}
function integer(n, min, max, message = "Invalid runtime pool limit") {
  if (!Number.isSafeInteger(n) || n < min || n > max)
    throw new RangeError(message);
  return n;
}

// Validate synchronously before spawning. Rust rechecks the actual launch.
export function runtimeLimit(name, value, message) {
  const rule = serverLimits[name];
  return integer(value === undefined ? rule.default : value, rule.min, rule.max, message);
}

export function maxIdleLimit(options, workers) {
  const maxIdle = options.maxIdleWorkers === undefined
    ? workers : runtimeLimit("maxIdleWorkers", options.maxIdleWorkers);
  if (maxIdle > workers) throw RangeError("maxIdleWorkers cannot exceed maxWorkers");
  return maxIdle;
}

export function workerExecutionMs(seconds, message) {
  const rule = executionTimeoutSeconds;
  return integer(seconds ?? rule.default, rule.min, rule.max, message) * 1000;
}

function identity(s) {
  if (typeof s !== "string" || !s.trim() || s.length > 512)
    throw new TypeError("Missing runtime identity");
  return s;
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
const digest = (value) => hash(JSON.stringify(value));
const entries = (obj) =>
  Object.entries(obj).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
const strategies = ["ephemeral", "session", "shared"]; // pool::route::Mode
const defaults = Object.freeze(Object.fromEntries(drivers
  .filter(d => d.sessionStrategy !== "ephemeral")
  .map(d => [d.backend, d.sessionStrategy])));

function selectMode(scheduler, engine, requested, binding) {
  const mode = scheduler.pool_mode(
    strategies.indexOf(defaults[engine]), strategies.indexOf(requested),
    binding?.policy?.extensionRegistry != null, engine === "dsh", binding?.steering === true,
  );
  if (!strategies[mode]) throw TypeError("Unsupported engine runtime mode");
  return strategies[mode];
}

// Rust checks per-turn requirements, including native-resume. Keep unknown
// fields in the identity, but never walk a potentially large transcript.
const turnFields = new Set([
  "executionId",
  "runId",
  "epoch",
  "input",
  "attachments",
  "history",
  "nativeSessionId",
  "requiredCapabilities",
]);
function stableSpec(spec) {
  const stable = Object.create(null);
  for (const key of Object.keys(spec ?? {}))
    if (key === "contextPlan" && spec[key]) {
      const { actorId, bindingRevision } = spec[key];
      stable[key] = { actorId, bindingRevision };
    } else if (!turnFields.has(key)) stable[key] = spec[key];
  return stable;
}

function projection({ sessionId, ...route }, share) {
  return hashCanonical([share ? null : identity(sessionId), route]);
}

async function describe(request, modes, width, scheduler) {
  const {
    binary,
    config,
    runtimeOwnerId: owner,
    runtimeActorId: actor,
    runtimeRevision: revision,
    runtimeSpec,
    runtimeSignal: signal,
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
  const mode = Object.hasOwn(modes, engine)
    ? selectMode(scheduler, engine, modes[engine], binding)
    : "ephemeral";
  const share = mode === "shared";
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
    share ? projection(spec, true) : full,
  ]);
  return {
    owner: digest(owner),
    configHash,
    key,
    mode,
    signal,
    engine,
    env,
    path,
    bin,
    session: digest([owner, session]),
    capacity: share ? width : 1,
    executionMs: workerExecutionMs(cfg.timeoutSeconds),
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
  argv = [
    "serve",
    "--stdio",
    "--config",
    route.path,
    "--pool",
    route.mode,
    "--capacity",
    String(route.capacity),
  ],
) {
  const child = spawn(route.bin, argv, {
    env: route.env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const channels = new Map();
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
    if (stopping) return Promise.reject(error("RUNTIME_CLOSED"));
    if (!reading) {
      const channel = randomUUID();
      const timer = setTimeout(() => finishRead(error("RUNTIME_STATS_TIMEOUT")), 5000);
      reading = { ...Promise.withResolvers(), timer, channel };
      child.stdin.write(JSON.stringify({ channel, stats: true }) + "\n", (e) => {
        if (e) transportLost();
      });
    }
    return reading.promise;
  }
  let stopping = false,
    retired = false,
    quarantined = false,
    nativePossible = false,
    drainTimer,
    deadline,
    killTimer;
  function terminate() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    // Only the Rust worker knows the identity of its native process group.
    // Allow time for release and group cleanup. Before the first run.start
    // the worker cannot have launched an engine.
    killTimer = setTimeout(
      () => child.kill("SIGKILL"),
      nativePossible ? 12000 : 500,
    );
    killTimer.unref();
  }
  function stop() {
    if (stopping) return;
    stopping = true;
    finishRead(error("RUNTIME_CLOSED"));
    clearTimeout(drainTimer);
    child.stdin.end();
    if (quarantined) return terminate();
    deadline = setTimeout(terminate, 12000);
    deadline.unref();
  }
  function retire() {
    if (retired) return;
    retired = true;
    if (!channels.size) stop();
    onChange();
  }
  function drainLimit() {
    // Existing peers retain a complete turn budget even if they were
    // admitted just before the fault. Only their first start can extend it.
    clearTimeout(drainTimer);
    drainTimer = setTimeout(stop, route.executionMs + 12000);
    drainTimer.unref();
  }
  function quarantine() {
    if (stopping || quarantined) return;
    quarantined = true;
    retire();
    if (channels.size) drainLimit();
  }
  function disconnect(channel, confirmed) {
    const lane = channels.get(channel);
    if (!lane) return;
    channels.delete(channel);
    lane.receive = undefined;
    lane.exitCode = confirmed ? 0 : 1;
    lane.emit("close");
    if (!channels.size && retired) stop();
    onChange();
  }
  // Loss of the physical transport affects every lane. No remaining client
  // can receive a close acknowledgement. Keep the slot until OS close.
  function transportLost() {
    if (stopping) return;
    retired = quarantined = true;
    stop();
    onChange();
  }
  child.on("error", transportLost);
  child.stdin.on("error", transportLost);
  child.once("close", (code) => {
    stopping = retired = true;
    finishRead(error("RUNTIME_CLOSED"));
    clearTimeout(drainTimer);
    clearTimeout(deadline);
    clearTimeout(killTimer);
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
    drain() {
      if (!retired && channels.size) {
        child.stdin.write(JSON.stringify({ channel: randomUUID(), drain: true }) + "\n", (e) => {
          if (e) transportLost();
        });
      }
      retire();
    },
    get retired() {
      return retired;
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
        child.stdin.write(JSON.stringify({ channel, close: true }) + "\n", (e) => {
          if (e) transportLost();
        });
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
          quarantine();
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
            started = nativePossible = true;
            if (quarantined && !stopping) drainLimit();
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
  const { modes: overrides = {} } = options;
  const limit = (name) => runtimeLimit(name, options[name]);
  const maxActive = limit("maxActive");
  const maxWorkers = limit("maxWorkers");
  const maxIdle = maxIdleLimit(options, maxWorkers);
  const { maxPerOwner = maxActive } = options;
  integer(maxPerOwner, 1, maxActive);
  const maxPerRuntime = limit("maxPerRuntime");
  const scheduler = newPolicy();
  const modes = { ...defaults, ...overrides };
  for (const [engine, requested] of Object.entries(modes))
    selectMode(scheduler, engine, requested);
  scheduler.pool_init(
    maxWorkers, maxActive, maxPerOwner, limit("maxPending"),
    limit("maxUses"), limit("idleMs"), limit("waitMs"),
  );
  scheduler.pool_max_idle(maxIdle);
  const slots = new Map(), pending = new Map();
  const drained = Promise.withResolvers();
  let serial = 0, launched = 0, reused = 0, unconfirmedExits = 0;
  let closed = false, scheduled = false, timer;

  function changed() {
    if (closed && !slots.size) drained.resolve();
    if (closed || scheduled) return;
    scheduled = true;
    queueMicrotask(schedule);
  }

  function setKeys(route) {
    // Only fixed-size digests cross into Wasm. Never retain a view across growth.
    const offset = scheduler.pool_keys();
    new Uint8Array(scheduler.memory.buffer, offset, 96).set(
      Buffer.from(route.owner + route.session + route.key, "hex"),
    );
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
      if (code !== 0) unconfirmedExits++;
      scheduler.pool_exit(id);
      slots.delete(id);
      changed();
    };
    let worker;
    if (route.mode === "ephemeral") {
      const child = spawn(route.bin, ["serve", "--stdio", "--config", route.path],
        { env: route.env, stdio: ["pipe", "pipe", "ignore"] });
      child.once("close", exit);
      worker = {
        retired: true, size: 1, retire() {},
        open: () => Object.assign(child, { check: route.check }),
      };
    } else {
      worker = createMultiplexWorker(route, () => {
        if (worker.retired) scheduler.pool_retire(id);
        changed();
      }, exit);
    }
    launched++;
    slots.set(id, { worker, engine: route.engine, mode: route.mode });
    return worker;
  }

  function schedule() {
    scheduled = false;
    if (closed) return;
    clearTimeout(timer);
    for (;;) {
      const now = Math.trunc(performance.now());
      const ticket = scheduler.pool_poll(now);
      if (!ticket) break;
      const id = scheduler.pool_target();
      if (id === -1) {
        slots.get(ticket).worker.retire();
        continue;
      }
      const job = pending.get(ticket);
      if (id === -2 || id === -3) {
        const reason = id === -3 ? "timeout" : "overflow";
        const waitMs = scheduler.pool_last_wait_ms();
        job.settle(Object.assign(error("RUNTIME_BUSY"), { reason, waitMs }));
        continue;
      }
      try {
        const worker = id === ticket ? launch(id, job.route) : slots.get(id).worker;
        const lane = worker.open(job.route);
        lane.executionMs = job.route.executionMs;
        lane.once("close", () => {
          scheduler.pool_release(ticket, performance.now());
          changed();
        });
        if (scheduler.pool_retiring(id)) worker.retire();
        if (id !== ticket) reused++;
        job.settle(null, lane);
      } catch (e) {
        scheduler.pool_release(ticket, performance.now());
        if (slots.has(id)) slots.get(id).worker.retire();
        else scheduler.pool_exit(id);
        job.settle(e);
      }
    }
    const delay = scheduler.pool_next_ms(performance.now());
    if (delay >= 0) {
      timer = setTimeout(schedule, delay);
      if (!pending.size) timer.unref();
    }
  }

  return Object.freeze({
    async [preflight](request) {
      if (closed) throw error("RUNTIME_CLOSED");
      const route = await describe(request, modes, maxPerRuntime, scheduler);
      if (closed) throw error("RUNTIME_CLOSED");
      route.check(request.spec);
      return () => {
        if (closed) throw error("RUNTIME_CLOSED");
        if (serial === 0x7fffffff) throw error("RUNTIME_TICKET_EXHAUSTED");
        verifyRevision(route);
        setKeys(route);
        if (!scheduler.pool_can_replace(route.capacity, route.mode === "ephemeral", performance.now()))
          throw Object.assign(error("RUNTIME_BUSY"), { reason: "overflow", waitMs: 0 });
      };
    },
    async [connect](request) {
      if (closed) throw error("RUNTIME_CLOSED");
      const route = await describe(request, modes, maxPerRuntime, scheduler);
      if (closed) throw error("RUNTIME_CLOSED");
      if (route.signal?.aborted) throw error("RUNTIME_CANCELLED");
      if (serial === 0x7fffffff) throw error("RUNTIME_TICKET_EXHAUSTED");
      const ticket = ++serial;
      return new Promise((resolve, reject) => {
        function settle(e, lane) {
          pending.delete(ticket);
          route.signal?.removeEventListener("abort", abort);
          if (e) reject(e);
          else resolve(lane);
        }
        function abort() {
          scheduler.pool_cancel(ticket, performance.now());
          settle(error("RUNTIME_CANCELLED"));
          changed();
        }
        route.signal?.addEventListener("abort", abort, { once: true });
        pending.set(ticket, { route, settle });
        setKeys(route);
        const submitted = Math.trunc(performance.now());
        scheduler.pool_submit(ticket, route.capacity, route.mode === "ephemeral", submitted);
        schedule();
      });
    },
    stats() {
      const offset = scheduler.pool_stats();
      const [active, waiting, workers, idle, retiring, draining,
        waited, totalWaitMs, maxWaitMs, timeouts, overflows] =
        new Float64Array(scheduler.memory.buffer, offset, 11);
      return {
        active, pending: waiting, workers, idle, retiring, draining: !!draining,
        launched, reused, unconfirmedExits, closed,
        queue: { waited, totalWaitMs, maxWaitMs, timeouts, overflows },
        runtimes: Array.from(slots, ([id, { worker, engine, mode }]) => ({
          engine, mode, active: worker.size,
          uses: scheduler.pool_uses(id), retiring: worker.retired,
        })),
      };
    },
    close() {
      if (closed) return drained.promise;
      closed = true;
      clearTimeout(timer);
      scheduler.pool_drain(performance.now());
      for (const job of pending.values()) job.settle(error("RUNTIME_CLOSED"));
      for (const { worker } of slots.values()) worker.retire();
      changed();
      return drained.promise;
    },
  });
}

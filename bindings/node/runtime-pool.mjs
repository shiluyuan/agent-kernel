// A pool belongs to a trusted server, never the browser. Rust validates the
// resolved launch profile again and owns native child groups and cancellation.
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { frameTransport, readWorkerFrames } from "./worker-frames.mjs";
import { drivers, executionTimeoutSeconds, serverLimits } from "./protocol.generated.mjs";

function error(code) {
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
const defaults = Object.freeze(Object.fromEntries(drivers
  .filter(d => d.sessionStrategy !== "ephemeral")
  .map(d => [d.backend, d.sessionStrategy])));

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
  return digest([share ? null : identity(sessionId), entries(route)]);
}

async function describe(request, modes, width) {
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
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch {
    throw Error("Invalid kernel configuration");
  }
  const program = cfg.backends?.[engine];
  const steering =
    engine === "dsh" &&
    ["AGENT_KERNEL_DSH_STEER_PORT", "AGENT_KERNEL_DSH_STEER_TOKEN"].some(
      (k) =>
        program?.env?.[k] !== undefined ||
        program?.inheritEnv?.includes(k) ||
        cfg.credentials?.[spec.credentialRef]?.includes(k),
    );
  // Extension registries can synthesize per-run MCP relay endpoints. Keep
  // these short lived so another lease cannot inherit a one-use token.
  const dynamic = cfg.policies?.[spec.policyRef]?.extensionRegistry != null;
  const mode =
    steering || dynamic || !Object.hasOwn(modes, engine)
      ? "ephemeral"
      : modes[engine];
  const share = mode === "shared";
  const full = projection(spec, false);
  const key = digest([
    owner,
    actor,
    revision,
    bin,
    path,
    hash(raw),
    entries(env),
    share ? projection(spec, true) : full,
  ]);
  return {
    owner,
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
    clearTimeout(drainTimer);
    child.stdin.end();
    if (quarantined) return terminate();
    deadline = setTimeout(terminate, 12000);
    deadline.unref();
  }
  function retire() {
    retired = true;
    if (!channels.size) stop();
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
  }
  child.on("error", transportLost);
  child.stdin.on("error", transportLost);
  child.once("close", (code) => {
    stopping = retired = true;
    clearTimeout(drainTimer);
    clearTimeout(deadline);
    clearTimeout(killTimer);
    for (const channel of channels.keys()) disconnect(channel, false);
    onExit(code);
  });
  readWorkerFrames(child.stdout, (packet) => {
    if (packet.retire === true) retire();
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

export const connect = Symbol("kernel pool admission");
export function openRuntime(pool, request) {
  if (!pool?.[connect]) throw TypeError("Expected a Kernel runtime pool");
  return pool[connect](request);
}

export function createRuntimePool(options = {}) {
  const { modes: overrides = {} } = options;
  const maxWorkers = runtimeLimit("maxWorkers", options.maxWorkers);
  const maxActive = runtimeLimit("maxActive", options.maxActive);
  const { maxPerOwner = maxActive } = options;
  integer(maxPerOwner, 1, maxActive);
  const maxPerRuntime = runtimeLimit("maxPerRuntime", options.maxPerRuntime);
  const maxPending = runtimeLimit("maxPending", options.maxPending);
  const waitMs = runtimeLimit("waitMs", options.waitMs);
  const idleMs = runtimeLimit("idleMs", options.idleMs);
  const maxUses = runtimeLimit("maxUses", options.maxUses);
  const modes = { ...defaults, ...overrides };
  for (const [key, mode] of Object.entries(modes)) {
    if (
      !Object.hasOwn(defaults, key) ||
      !["ephemeral", "session", "shared"].includes(mode) ||
      (defaults[key] !== "shared" && mode === "shared")
    )
      throw TypeError("Unsupported engine runtime mode");
  }
  const slots = new Set(),
    active = new Map(),
    queue = [];
  let closed = false,
    launched = 0,
    reused = 0,
    unconfirmedExits = 0;
  const drained = Promise.withResolvers();
  function changed() {
    if (closed && slots.size === 0) drained.resolve();
    else queueMicrotask(schedule);
  }
  function launch(route) {
    const slot = {
      key: route.key,
      used: 0,
      affinity: new Set(),
      engine: route.engine,
      mode: route.mode,
      capacity: route.capacity,
    };
    slots.add(slot);
    const exit = (code) => {
      if (code !== undefined && code !== 0) unconfirmedExits++;
      clearTimeout(slot.timer);
      slots.delete(slot);
      changed();
    };
    try {
      if (route.mode === "ephemeral") {
        const child = spawn(
          route.bin,
          ["serve", "--stdio", "--config", route.path],
          { env: route.env, stdio: ["pipe", "pipe", "ignore"] },
        );
        child.once("close", exit);
        slot.worker = {
          retired: true,
          size: 1,
          open: () => Object.assign(child, { check: route.check }),
          retire() {},
        };
      } else slot.worker = createMultiplexWorker(route, changed, exit);
      launched++;
      return slot;
    } catch (e) {
      exit();
      throw e;
    }
  }
  function acquire(route) {
    if (active.size >= maxActive || active.has(route.session)) return;
    let count = 0;
    for (const owner of active.values()) if (owner === route.owner) count++;
    if (count >= maxPerOwner) return;
    // A warm DSH runtime still owns its session write handle. Wait for
    // that slot or its complete exit, even when another worker is idle.
    let slot = [...slots].find((s) => s.affinity.has(route.session));
    if (slot && slot.key !== route.key) {
      // A new environment or config can select a different worker without
      // changing the native session directory. Wait for the old lock to go.
      slot.worker.retire();
      return;
    }
    if (slot && (slot.worker.retired || slot.worker.size >= slot.capacity))
      return;
    if (!slot)
      for (const s of slots)
        if (
          s.key === route.key &&
          !s.worker.retired &&
          s.worker.size < s.capacity
        ) {
          slot = s;
          break;
        }
    if (!slot) {
      if (slots.size >= maxWorkers) {
        // Evict an idle partition, never an active session. Wait for actual exit.
        if (![...slots].some((s) => s.worker.retired && !s.worker.size)) {
          const idle = [...slots]
            .filter((s) => !s.worker.size)
            .sort((a, b) => a.last - b.last)[0];
          idle?.worker.retire();
        }
        return;
      }
      slot = launch(route);
    } else reused++;
    clearTimeout(slot.timer);
    const lane = slot.worker.open(route);
    lane.executionMs = route.executionMs;
    slot.affinity.add(route.session);
    active.set(route.session, route.owner);
    if (++slot.used >= maxUses) slot.worker.retire();
    lane.once("close", () => {
      active.delete(route.session);
      if (!slot.worker.size && !slot.worker.retired) {
        slot.last = Date.now();
        slot.timer = setTimeout(() => slot.worker.retire(), idleMs);
        slot.timer.unref();
      }
      changed();
    });
    return lane;
  }
  function schedule() {
    if (closed) return;
    for (const job of [...queue]) {
      if (job.route.signal?.aborted) {
        job.abort();
        continue;
      }
      try {
        const lane = acquire(job.route);
        if (lane) job.settle(null, lane);
      } catch (err) {
        job.settle(err);
      }
    }
  }
  return Object.freeze({
    async [connect](request) {
      if (closed) throw error("RUNTIME_CLOSED");
      const route = await describe(request, modes, maxPerRuntime);
      if (closed) throw error("RUNTIME_CLOSED");
      if (route.signal?.aborted) throw error("RUNTIME_CANCELLED");
      return new Promise((resolve, reject) => {
        let timer;
        const job = {
          route,
          abort: () => job.settle(error("RUNTIME_CANCELLED")),
          settle(e, lane) {
            const i = queue.indexOf(job);
            if (i === -1) return;
            queue.splice(i, 1);
            clearTimeout(timer);
            route.signal?.removeEventListener("abort", job.abort);
            if (e) reject(e);
            else resolve(lane);
          },
        };
        route.signal?.addEventListener("abort", job.abort, { once: true });
        queue.push(job);
        timer = setTimeout(() => job.settle(error("RUNTIME_BUSY")), waitMs);
        schedule();
        if (queue.length > maxPending) job.settle(error("RUNTIME_BUSY"));
      });
    },
    stats() {
      return {
        active: active.size,
        pending: queue.length,
        workers: slots.size,
        launched,
        reused,
        unconfirmedExits,
        closed,
        runtimes: [...slots].map((s) => ({
          engine: s.engine,
          mode: s.mode,
          active: s.worker.size,
          uses: s.used,
          retiring: s.worker.retired,
        })),
      };
    },
    close() {
      closed = true;
      for (const job of [...queue]) job.settle(error("RUNTIME_CLOSED"));
      for (const slot of slots) slot.worker.retire();
      changed();
      return drained.promise;
    },
  });
}

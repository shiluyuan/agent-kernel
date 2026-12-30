import { isRecord, identifier, checked, controller, wire, connect, preflight } from "./runtime-connection.mjs";
import { historyText } from "./history-text.mjs";
import { interruptible } from "./host-callback.mjs";
import { historyLimits } from "./protocol.generated.mjs";
import { hashCanonical } from "./canonical-json.mjs";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve as resolvePath } from "node:path";
import { createRuntimePool, error as managerError } from "./runtime-pool.mjs";
import { createRuntimeSupervisorPool } from "./runtime-supervisor.mjs";
import { continuationSpec, profileInfo, runtimeProfileOptions } from "./runtime-profile.mjs";
import { portableTranscriptToHistory } from "./portable-transcript.mjs";
import { harnesses } from "./protocol.generated.mjs";

const path = (value, key) => identifier(value, "route." + key + " must be a non-empty string", Infinity);

function continuation(start, value, route) {
  const history = Array.isArray(value) && value.length <= historyLimits.maxMessages
    ? Array.from(value, message => {
        if (!isRecord(message)) return null;
        const { role, content, agentId } = message;
        if (role !== "user" && role !== "assistant") return false;
        return { role, content: historyText(content, "history.content", historyLimits.contentChars, true),
          ...(agentId !== undefined && { agentId: historyText(agentId, "history.agentId", historyLimits.agentChars) }) };
      }) : null;
  const spec = isRecord(start) ? { ...start } : null;
  checked("continuation", {
    roles: history?.map(m => m && true), bytes: Buffer.byteLength(JSON.stringify(history)),
    start: spec && wire().startFields.map(key => spec[key] !== undefined),
  });
  return structuredClone(continuationSpec(spec, route, history));
}

function routeSnapshot(route) {
  if (route === undefined) return undefined;
  if (!isRecord(route))
    throw new TypeError("Expected a runtime route object");
  const copy = {};
  for (const [key, value] of Object.entries(route)) {
    if (key === "env") {
      if (value === undefined) continue;
      if (!isRecord(value))
        throw new TypeError("route.env must be an environment object");
      const env = { ...value };
      for (const [name, item] of Object.entries(env))
        if (!name || /[=\0]/.test(name) ||
            (item !== undefined && (typeof item !== "string" || item.includes("\0"))))
          throw new TypeError("Invalid runtime route environment");
      copy.env = Object.freeze(env);
    } else if (key === "binary" || key === "config") {
      if (value === undefined) continue;
      if (path(value, key).includes("\0"))
        throw new TypeError("Invalid runtime route path");
      copy[key] = value;
    } else throw new TypeError("Unknown runtime route option");
  }
  return Object.freeze(copy);
}

function supervisorEligible(request) {
  const spec = request.runtimeSpec ?? {};
  // The generated descriptor is produced from the Rust catalog. Explicit
  // profile metadata wins, which keeps custom Harness IDs fully dynamic while
  // preserving compatibility for old backend-only profiles.
  const descriptor = harnesses.find(entry =>
    entry.harnessId === spec.harnessRef || entry.backend === spec.backend);
  const strategy = spec.sessionStrategy ?? descriptor?.sessionStrategy;
  return strategy === "shared" || strategy === "session";
}

function supervisorHostBinary(request, options) {
  const explicit = options?.hostBinary ?? process.env.AGENT_KERNEL_HOST;
  if (explicit) return resolvePath(explicit);
  if (!request.binary) return null;
  return join(dirname(resolvePath(request.binary)), "agent-kernel-host");
}

function adaptiveRuntimePool(createLegacy, options = {}) {
  let legacy;
  const getLegacy = () => legacy ??= createLegacy();
  const supervisors = new Map();
  const disabled = new Set();
  let closed = false;
  const prefer = options.preferRustSupervisor !== false;
  const supervisorOptions = options.runtimeSupervisorOptions ?? {};
  const fallback = (error) => [
    "ENOENT", "EACCES", "RUNTIME_SUPERVISOR_EXITED",
    "RUNTIME_SUPERVISOR_CLOSED", "RUNTIME_SUPERVISOR_UNSUPPORTED",
  ].includes(error?.code);
  const getSupervisor = (request) => {
    if (!prefer || !supervisorEligible(request)) return null;
    const hostBinary = supervisorHostBinary(request, supervisorOptions);
    if (!hostBinary || !existsSync(hostBinary) || disabled.has(hostBinary)) return null;
    let pool = supervisors.get(hostBinary);
    if (!pool) {
      pool = createRuntimeSupervisorPool({
        ...supervisorOptions,
        hostBinary,
        distribution: supervisorOptions.distribution ?? dirname(dirname(hostBinary)),
        maxSessions: supervisorOptions.maxSessions ?? options.maxSessions,
        maxActive: supervisorOptions.maxActive ?? options.maxActive ?? 32,
      });
      supervisors.set(hostBinary, pool);
    }
    return pool;
  };
  const call = async (symbol, request) => {
    const supervisor = getSupervisor(request);
    if (!supervisor) return getLegacy()[symbol](request);
    try {
      return await supervisor[symbol](request);
    } catch (error) {
      if (!fallback(error)) throw error;
      disabled.add(supervisorHostBinary(request, supervisorOptions));
      return getLegacy()[symbol](request);
    }
  };
  return Object.freeze({
    async [connect](request) { return call(connect, request); },
    async [preflight](request) { return call(preflight, request); },
    stats() {
      const legacyStats = legacy?.stats?.();
      const supervisorStats = [...supervisors.values()]
        .map(pool => pool.statsSnapshot?.())
        .filter(Boolean);
      if (!legacyStats && supervisorStats.length === 1) return supervisorStats[0];
      if (!legacyStats && supervisorStats.length > 0) return { supervisors: supervisorStats };
      if (legacyStats && supervisorStats.length > 0)
        return { ...legacyStats, supervisors: supervisorStats };
      return legacyStats ?? {
        backend: "adaptive-runtime-pool",
        workers: 0,
        active: 0,
        pending: 0,
        closed,
      };
    },
    async close() {
      closed = true;
      await Promise.allSettled([...supervisors.values()].map(pool => pool.close?.()));
      await legacy?.close?.();
    },
  });
}

function physicalRouteKey(route, fields) {
  if (!route) return null;
  return hashCanonical([
    route.binary,
    route.config,
    Object.entries(route.env ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    fields?.revision,
    fields?.profile?.runtimeSpec?.backend,
  ]);
}

// The manager keeps only callbacks and process handles. Private route values
// and actor IDs are represented by per-instance equality keys inside Rust.
export function createRuntimeManager({
  createClient, previewContinuation, runtimePool, poolOptions, runtimeSupervisorPool,
  runtimeSupervisorOptions, preferRustSupervisor = true, ownsPool,
  binary, config, env = process.env, routeForProfile, maxSessions = 1024,
} = {}) {
  if (typeof createClient !== "function") throw TypeError("createClient must be a function");
  if (routeForProfile !== undefined && typeof routeForProfile !== "function")
    throw TypeError("routeForProfile must be a function");
  const step = controller("manager"), salt = randomUUID();
  const handles = new Set(), managed = new WeakMap();
  const shutdown = new AbortController();
  let closing;
  step("init", Number.isSafeInteger(maxSessions) ? maxSessions : null);

  const defaults = routeSnapshot({ binary, config, env });
  const pool = runtimePool ?? runtimeSupervisorPool ?? adaptiveRuntimePool(
    () => createRuntimePool(poolOptions), {
    maxSessions,
    maxActive: poolOptions?.maxActive,
    preferRustSupervisor,
    runtimeSupervisorOptions,
    },
  );
  const closePool = ownsPool ?? (runtimePool === undefined && runtimeSupervisorPool === undefined);

  function plan(input) {
    const { profile, identity, sessionId } = profileInfo(input);
    const options = runtimeProfileOptions(profile);
    const keys = {
      scope: hashCanonical([salt, identity.ownerId, sessionId]),
      actor: hashCanonical([salt, identity.actorId]),
      profile: hashCanonical([salt, options]),
    };
    const { ownerId, actorId, revision } = identity;
    return { keys, options, fields: { ownerId, actorId, revision, sessionId, profile } };
  }

  const cancelled = () => managerError(closing ? "RUNTIME_MANAGER_CLOSED" : "RUNTIME_CANCELLED");
  function signalFor(request, preview) {
    if (request.runtimeSignal !== undefined && !(request.runtimeSignal instanceof AbortSignal))
      throw TypeError("runtimeSignal must be an AbortSignal");
    return AbortSignal.any([shutdown.signal, request.runtimeSignal, preview].filter(Boolean));
  }

  async function resolveRoute(request, runtimeSignal) {
    const override = routeSnapshot(request.route);
    const resolved = routeForProfile && await interruptible(runtimeSignal,
      () => routeForProfile(request.profile, { ...request, route: override, runtimeSignal }), cancelled);
    const route = { ...defaults, ...routeSnapshot(resolved), ...override };
    path(route.binary, "binary");
    path(route.config, "config");
    return Object.freeze(route);
  }

  function dispose(entry) {
    step("release", entry.lease);
    handles.delete(entry);
  }

  function retire(entry) {
    if (!entry.closing) {
      step("retire", entry.lease);
      entry.closing = Promise.resolve().then(() => entry.client.close()).finally(() => dispose(entry));
      entry.preview?.abort();
    }
    return entry.closing;
  }

  // Rust reserves the replacement before the first await. Release is keyed by
  // generation, so late callbacks can never free another client's reservation.
  function install(lease, fields, request, runtimeSignal, previous, resolved) {
    const entry = { lease, request, fields };
    handles.add(entry);
    entry.ready = (async () => {
      try {
        const route = resolved ?? await resolveRoute(request, runtimeSignal);
        entry.route = route;
        const isolatedReplacement = !!previous &&
          physicalRouteKey(previous.route, previous.fields) !== physicalRouteKey(route, fields);
        // A same-generation continuation can reuse the resident physical
        // lane. Retire that idle client before opening its next turn. Route
        // changes use the isolated two-phase path below and keep the old
        // generation alive until the replacement is accepted.
        if (previous && !isolatedReplacement) await retire(previous);
        step("check", [lease, runtimeSignal.aborted]);
        const options = { ...request };
        for (const key of wire().reserved) delete options[key];
        const client = await createClient({
          ...options, ...route, runtimePool: pool, runtimeProfile: fields.profile, runtimeSignal,
          // Same physical Worker routes can reuse the existing pool lane.
          // A changed binary/config/environment gets an isolated temporary
          // child so the previous generation remains usable until acceptance.
          runtimeReplacement: isolatedReplacement,
        });
        if (typeof client?.close !== "function") throw TypeError("createClient must return a KernelClient");
        entry.client = client;
        const close = () => retire(entry);
        const proxy = new Proxy(client, {
          get(target, key, receiver) {
            if (key === "close") return close;
            const value = Reflect.get(target, key, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        const result = Object.freeze({
          leaseId: randomUUID(), ...fields, client: proxy, completion: client.completion, close,
        });
        step("ready", [lease, runtimeSignal.aborted]);
        managed.set(result, entry);
        return result;
      } catch (error) {
        if (entry.client) await retire(entry).catch(() => {});
        else dispose(entry);
        throw error;
      }
    })();
    return entry.ready;
  }

  async function open(input = {}) {
    if (closing) throw cancelled();
    if (!isRecord(input))
      throw TypeError("RuntimeManager.open expects an options object");
    const request = { ...input };
    const signal = signalFor(request);
    const { keys, fields } = plan(request.profile);
    request.profile = fields.profile;
    return install(step("open", [keys, signal.aborted]), fields, request, signal);
  }

  async function continueSession(current, options = {}) {
    if (closing) throw cancelled();
    const previous = managed.get(current);
    // Reject unusable handles before invoking any option getters. The Rust
    // preview below checks again in case a getter changed the reservation.
    if (!previous || previous.closing) throw managerError("RUNTIME_UNKNOWN_LEASE");
    if (previous.preview) throw managerError("RUNTIME_SESSION_BUSY");
    if (!isRecord(options))
      throw TypeError("RuntimeManager.continue expects an options object");
    const { profile, history, transcript, runtimeSignal, route } = options;
    const next = plan(profile);
    const { lease, source } = step("preview", [
      previous.lease, next.keys, history !== undefined, transcript !== undefined,
    ]);
    const request = { ...previous.request, profile: next.fields.profile, route, runtimeSignal };
    const preview = previous.preview = new AbortController();
    let resolved, spec, signal;
    try {
      const messages = source === "transcript" ? portableTranscriptToHistory(transcript) : history;
      spec = continuation(options.start, messages, next.options.runtimeSpec);
      signal = signalFor(request, preview.signal);
      if (signal.aborted) throw cancelled();
      resolved = await resolveRoute(request, signal);
      if (previewContinuation)
        await interruptible(signal, () => previewContinuation({
          pool, route: resolved, identity: next.options, spec: structuredClone(spec), signal, request: { ...request },
        }), cancelled);
      step("commit", [lease, signal.aborted]);
    } catch (error) {
      step("rollback", lease);
      throw error;
    } finally {
      previous.preview = undefined;
    }
    const replacement = await install(lease, next.fields, request, signal, previous, resolved);
    try {
      await interruptible(signal, () => replacement.client.start(spec), cancelled);
      // Keep the old generation alive until the replacement has completed
      // admission, process/session binding and input acceptance. A failed
      // switch therefore leaves the current runtime usable. Once accepted,
      // retire the previous generation and release its Rust lease.
      await retire(previous);
      return replacement;
    } catch (error) {
      await replacement.close().catch(() => {});
      throw error;
    }
  }

  function close() {
    if (!closing) {
      step("close");
      closing = Promise.resolve().then(async () => {
        await Promise.allSettled([...handles].map(entry => entry.ready.then(() => retire(entry))));
        if (closePool) await pool.close?.();
      });
      shutdown.abort(cancelled());
    }
    return closing;
  }

  return Object.freeze({
    open, acquire: open, continue: continueSession, switch: continueSession, close,
    runtimePool: pool,
    async release(lease) {
      const entry = managed.get(lease);
      if (!entry) throw managerError("RUNTIME_UNKNOWN_LEASE");
      return retire(entry);
    },
    stats: () => Object.freeze({ ...step("stats"), pool: pool.stats?.() }),
  });
}

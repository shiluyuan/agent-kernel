import { decide } from "./rust-policy.mjs";
import { historyText } from "./history-text.mjs";
import { interruptible } from "./host-callback.mjs";
import { historyLimits } from "./protocol.generated.mjs";
import { randomUUID } from "node:crypto";
import { createRuntimePool } from "./runtime-pool.mjs";
import { continuationSpec, runtimeProfileOptions } from "./runtime-profile.mjs";
import { portableTranscriptToHistory } from "./portable-transcript.mjs";

function managerError(code, message = code) {
  return Object.assign(new Error(message), { code });
}

function nonEmptyString(value, name) {
  if (typeof value !== "string" || !value.trim())
    throw new TypeError(`${name} must be a non-empty string`);
  return value;
}

function maxSessionsValue(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 65536)
    throw new RangeError("maxSessions must be an integer between 1 and 65536");
  return value;
}

function optionalSignal(value) {
  if (value !== undefined && !(value instanceof AbortSignal))
    throw new TypeError("runtimeSignal must be an AbortSignal");
}

// Validate the complete snapshot before closing a working lease. A converter
// may accept more segments than the worker can ingest in one request.
function continuationHistory(value) {
  const { contentChars, agentChars } = historyLimits;
  if (!Array.isArray(value) || !decide("routing", "history", [value.length, 2]))
    throw new TypeError("continuation history must be an array within the message limit");
  const history = Array.from(value, (message) => {
    if (!message || typeof message !== "object" || Array.isArray(message))
      throw new TypeError("invalid continuation history message");
    const { role, content, agentId } = message;
    if (role !== "user" && role !== "assistant")
      throw new TypeError("invalid continuation history role");
    return Object.freeze({
      role, content: historyText(content, "history.content", contentChars, true),
      ...(agentId !== undefined && { agentId: historyText(agentId, "history.agentId", agentChars) }),
    });
  });
  if (!decide("routing", "history", [history.length, Buffer.byteLength(JSON.stringify(history))]))
    throw new TypeError("continuation history exceeds the byte limit");
  return history;
}

function continuationStart(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("continuation start must be an execution object");
  // Check the exact values that will be cloned for preview and start.
  const start = { ...value };
  const blocked = decide("routing", "start", [
    start.contextPlan !== undefined, start.nativeSessionId !== undefined, start.history !== undefined,
  ]);
  if (blocked === "contextPlan")
    throw new TypeError("continuation history cannot include contextPlan");
  if (blocked === "nativeSessionId")
    throw managerError(
      "RUNTIME_NATIVE_RESUME_FORBIDDEN",
      "continuation must start from conversation history and cannot reuse a native session",
    );
  if (blocked === "history")
    throw new TypeError("pass continuation history separately from start");
  return start;
}

function sessionKey(ownerId, sessionId) {
  return JSON.stringify([ownerId, sessionId]);
}

function routeSnapshot(route) {
  if (route === undefined) return undefined;
  if (!route || typeof route !== "object" || Array.isArray(route))
    throw new TypeError("Expected a runtime route object");
  const copy = {};
  for (const [key, value] of Object.entries(route)) {
    if (key === "env") {
      if (value === undefined) continue;
      if (!value || typeof value !== "object" || Array.isArray(value))
        throw new TypeError("route.env must be an environment object");
      const env = { ...value };
      for (const [name, item] of Object.entries(env))
        if (!name || /[=\0]/.test(name) ||
            (item !== undefined && (typeof item !== "string" || item.includes("\0"))))
          throw new TypeError("Invalid runtime route environment");
      copy.env = Object.freeze(env);
    } else if (key === "binary" || key === "config") {
      if (value === undefined) continue;
      if (nonEmptyString(value, "route." + key).includes("\0"))
        throw new TypeError("Invalid runtime route path");
      copy[key] = value;
    } else throw new TypeError("Unknown runtime route option");
  }
  return Object.freeze(copy);
}

function profileIdentity(profile) {
  const options = runtimeProfileOptions(profile);
  const session = options.runtimeSpec.sessionId;
  // RuntimeProfile is frozen and normalized, so this serialisation is a
  // deterministic admission identity for owner, actor, revision and route.
  const identity = JSON.stringify([
    options.runtimeOwnerId,
    options.runtimeActorId ?? null,
    options.runtimeRevision ?? null,
    options.runtimeSpec,
  ]);
  return { options, session, identity };
}

/**
 * Create a trusted host-side manager for RuntimeProfile leases.
 *
 * `createClient` is injected by index.mjs to avoid a module cycle. It is also
 * useful for host-level tests that need to assert admission and lifecycle
 * behaviour without launching a native worker.
 */
export function createRuntimeManager({
  createClient,
  previewContinuation,
  runtimePool,
  poolOptions,
  ownsPool,
  binary,
  config,
  env = process.env,
  routeForProfile,
  maxSessions = 1024,
} = {}) {
  if (typeof createClient !== "function")
    throw TypeError("createClient must be a function");
  if (routeForProfile !== undefined && typeof routeForProfile !== "function")
    throw TypeError("routeForProfile must be a function");
  maxSessionsValue(maxSessions);
  const defaults = routeSnapshot({ binary, config, env });
  const pool = runtimePool ?? createRuntimePool(poolOptions);
  const closePool = ownsPool ?? runtimePool === undefined;
  const leases = new Map();
  const managedEntries = new WeakMap();
  let closed = false;
  let closePromise;

  function releaseEntry(entry) {
    if (leases.get(entry.key) === entry) leases.delete(entry.key);
  }

  function closeEntry(entry) {
    if (entry.closePromise) return entry.closePromise;
    entry.switching?.abort();
    if (!entry.client) {
      entry.closed = true;
      releaseEntry(entry);
      return Promise.resolve();
    }
    entry.closePromise = (async () => {
      try {
        await entry.client.close();
      } finally {
        entry.closed = true;
        releaseEntry(entry);
      }
    })();
    return entry.closePromise;
  }

  async function resolveRoute(profile, request) {
    const override = routeSnapshot(request.route);
    const resolved = routeForProfile && await interruptible(
      request.runtimeSignal,
      () => routeForProfile(profile, { ...request, route: override }),
      () => managerError(closed ? "RUNTIME_MANAGER_CLOSED" : "RUNTIME_CANCELLED"),
    );
    const route = { ...defaults, ...routeSnapshot(resolved), ...override };
    nonEmptyString(route.binary, "route.binary");
    nonEmptyString(route.config, "route.config");
    return Object.freeze(route);
  }

  const open = (request = {}) => admit(request);

  async function admit(request, replacement) {
    if (closed) throw managerError("RUNTIME_MANAGER_CLOSED");
    if (typeof request !== "object" || request === null || Array.isArray(request))
      throw TypeError("RuntimeManager.open expects an options object");
    optionalSignal(request.runtimeSignal);
    const profile = request.profile;
    const { options: normalized, session, identity } = profileIdentity(profile);
    const key = sessionKey(normalized.runtimeOwnerId, session);
    const existing = leases.get(key);
    const rejection = decide("routing", "admission", {
      replacing: !!replacement,
      current: !!existing && existing === replacement?.previous && !existing.closePromise,
      occupied: !!existing,
      identical: existing?.identity === identity,
      full: leases.size >= maxSessions,
      cancelled: !!request.runtimeSignal?.aborted,
    });
    if (rejection) throw managerError(rejection);

    const entry = {
      key,
      leaseId: randomUUID(),
      profile,
      identity,
      session,
      client: null,
      ready: null,
      closePromise: null,
      closed: false,
      request,
      abortController: new AbortController(),
    };
    // Reserve before any await. This makes concurrent opens for the same lane
    // deterministic and prevents a slow route resolver from being bypassed.
    leases.set(key, entry);

    entry.ready = (async () => {
      try {
        const runtimeSignal = AbortSignal.any(
          [request.runtimeSignal, entry.abortController.signal].filter(Boolean),
        );
        // Replace the map entry before draining so another open cannot steal
        // the session. The previous client stays live throughout preflight.
        if (replacement) await closeEntry(replacement.previous);
        const route = replacement?.route ?? await resolveRoute(profile, { ...request, runtimeSignal });
        if (closed) throw managerError("RUNTIME_MANAGER_CLOSED");
        if (runtimeSignal.aborted)
          throw managerError("RUNTIME_CANCELLED");
        const {
          profile: _profile,
          route: _route,
          binary: _binary,
          config: _config,
          env: _env,
          runtimeOwnerId: _owner,
          runtimeActorId: _actor,
          runtimeRevision: _revision,
          runtimeSpec: _spec,
          runtimePool: _pool,
          ...clientRequest
        } = request;
        const client = await createClient({
          ...clientRequest,
          ...route,
          runtimePool: pool,
          runtimeProfile: profile,
          runtimeSignal,
        });
        if (!client || typeof client.close !== "function")
          throw TypeError("createClient must return a KernelClient");
        if (closed || runtimeSignal.aborted) {
          await Promise.resolve().then(() => client.close()).catch(() => {});
          throw managerError(closed ? "RUNTIME_MANAGER_CLOSED" : "RUNTIME_CANCELLED");
        }
        entry.client = client;
        return client;
      } catch (error) {
        releaseEntry(entry);
        throw error;
      }
    })();

    try {
      const client = await entry.ready;
      const close = () => closeEntry(entry);
      // The proxy keeps manager ownership even when a host calls
      // managed.client.close() directly. Methods are bound to the real client
      // so the proxy does not alter KernelClient's `this` semantics.
      const managedClient = new Proxy(client, {
        get(target, property, receiver) {
          if (property === "close") return close;
          const value = Reflect.get(target, property, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const managed = Object.freeze({
        leaseId: entry.leaseId,
        ownerId: normalized.runtimeOwnerId,
        actorId: normalized.runtimeActorId,
        revision: normalized.runtimeRevision,
        sessionId: session,
        profile,
        client: managedClient,
        completion: client.completion,
        close,
      });
      managedEntries.set(managed, entry);
      return managed;
    } catch (error) {
      await entry.ready.catch(() => {});
      throw error;
    }
  }

  function stats() {
    const poolStats = typeof pool.stats === "function" ? pool.stats() : undefined;
    return Object.freeze({
      sessions: leases.size,
      opening: [...leases.values()].filter((entry) => !entry.client).length,
      active: [...leases.values()].filter((entry) => entry.client).length,
      closed,
      pool: poolStats,
    });
  }

  async function release(managed) {
    const entry = managedEntries.get(managed);
    if (!entry) throw managerError("RUNTIME_UNKNOWN_LEASE");
    return closeEntry(entry);
  }

  /**
   * Continue a logical conversation on a new model and/or harness.
   *
   * The old native runtime is closed before admission of the new route. The
   * caller supplies durable conversation history, so a new harness never
   * receives a native session id owned by another harness or provider.
   */
  async function continueSession(managed, options = {}) {
    const previous = managedEntries.get(managed);
    if (closed) throw managerError("RUNTIME_MANAGER_CLOSED");
    if (!previous || previous.closed || previous.closePromise)
      throw managerError("RUNTIME_UNKNOWN_LEASE");
    if (previous.switching) throw managerError("RUNTIME_SESSION_BUSY");
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new TypeError("RuntimeManager.continue expects an options object");
    const profile = options.profile;
    const next = profileIdentity(profile);
    const { history: supplied, transcript } = options;
    const source = decide("routing", "continue", {
      sameSession: next.session === previous.session,
      sameOwner: next.options.runtimeOwnerId === managed.ownerId,
      sameActor: next.options.runtimeActorId === managed.actorId,
      history: supplied !== undefined,
      transcript: transcript !== undefined,
    });
    if (source === "scope")
      throw managerError(
        "RUNTIME_CONTINUATION_SCOPE",
        "continuation must keep the same owner, actor and logical session",
      );
    if (source === "conflict")
      throw new TypeError("pass either continuation history or transcript, not both");
    const history = continuationHistory(
      source === "transcript" ? portableTranscriptToHistory(transcript) : supplied,
    );
    const start = continuationStart(options.start);
    // Keep nested input identical between the preview and the subsequent start.
    const spec = structuredClone(continuationSpec(start, next.options.runtimeSpec, history));
    optionalSignal(options.runtimeSignal);
    if (options.runtimeSignal?.aborted) throw managerError("RUNTIME_CANCELLED");

    // Preserve the host callbacks and per-client limits from the original
    // lease. A continuation may override the route or abort signal only.
    const {
      profile: _previousProfile,
      route: _previousRoute,
      runtimeSignal: _previousSignal,
      ...continuationRequest
    } = previous.request;
    const request = {
      ...continuationRequest,
      profile,
      ...(options.route === undefined ? {} : { route: options.route }),
      ...(options.runtimeSignal === undefined ? {} : { runtimeSignal: options.runtimeSignal }),
    };
    // Resolve once while the old client is still usable. Cancellation of the
    // switch must not abort that client or wait for a stalled route resolver.
    previous.switching = new AbortController();
    const runtimeSignal = AbortSignal.any(
      [request.runtimeSignal, previous.abortController.signal, previous.switching.signal].filter(Boolean),
    );
    let route;
    try {
      route = await resolveRoute(profile, { ...request, runtimeSignal });
      if (previewContinuation) {
        await interruptible(
          runtimeSignal,
          () => previewContinuation({ pool, route, identity: next.options, spec, signal: runtimeSignal, request }),
          () => managerError(closed ? "RUNTIME_MANAGER_CLOSED" : "RUNTIME_CANCELLED"),
        );
      }
      if (closed) throw managerError("RUNTIME_MANAGER_CLOSED");
      if (runtimeSignal.aborted) throw managerError("RUNTIME_CANCELLED");
    } finally {
      previous.switching = null;
    }
    let managedNext;
    try {
      managedNext = await admit(request, { previous, route });
      await managedNext.client.start(spec);
      return managedNext;
    } catch (error) {
      await managedNext?.close().catch(() => {});
      throw error;
    }
  }

  function close() {
    if (closePromise) return closePromise;
    closed = true;
    for (const entry of leases.values()) entry.abortController.abort(
      managerError("RUNTIME_MANAGER_CLOSED"),
    );
    closePromise = (async () => {
      // Await admission first. A route resolver or client constructor may be
      // in flight, and the resulting client must be closed before the pool.
      await Promise.allSettled([...leases.values()].map((entry) => entry.ready));
      await Promise.allSettled(
        [...leases.values()].map((entry) => closeEntry(entry)),
      );
      if (closePool && typeof pool.close === "function") await pool.close();
    })();
    return closePromise;
  }

  return Object.freeze({
    open,
    acquire: open,
    release,
    continue: continueSession,
    switch: continueSession,
    stats,
    close,
    runtimePool: pool,
  });
}

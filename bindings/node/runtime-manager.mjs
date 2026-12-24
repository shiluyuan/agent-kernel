import { randomUUID } from "node:crypto";
import { createRuntimePool } from "./runtime-pool.mjs";
import { runtimeProfileOptions } from "./runtime-profile.mjs";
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

function continuationHistory(value) {
  if (!Array.isArray(value) || value.length > 4096)
    throw new TypeError("continuation history must be an array of messages");
  return value.map((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message))
      throw new TypeError("continuation history contains an invalid message");
    if (message.role !== "user" && message.role !== "assistant")
      throw new TypeError("continuation history message role is invalid");
    if (typeof message.content !== "string" || message.content.length > 256 * 1024)
      throw new TypeError("continuation history message content is invalid");
    return Object.freeze({
      role: message.role,
      content: message.content,
      ...(message.agentId === undefined ? {} : { agentId: nonEmptyString(message.agentId, "history.agentId") }),
    });
  });
}

function continuationStart(value) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError("continuation start must be an execution object");
  if (value.nativeSessionId !== undefined)
    throw managerError(
      "RUNTIME_NATIVE_RESUME_FORBIDDEN",
      "continuation must start from conversation history and cannot reuse a native session",
    );
  if (value.history !== undefined)
    throw new TypeError("pass continuation history separately from start");
  return { ...value };
}

function sessionKey(ownerId, sessionId) {
  return JSON.stringify([ownerId, sessionId]);
}

function routePart(route, key, fallback) {
  const value = route?.[key] ?? fallback;
  if (key === "env") return value == null ? process.env : value;
  return nonEmptyString(value, `route.${key}`);
}

function normalizeRoute(route, defaults) {
  const env = routePart(route, "env", defaults.env);
  if (typeof env !== "object" || env === null || Array.isArray(env))
    throw new TypeError("route.env must be an environment object");
  return Object.freeze({
    binary: routePart(route, "binary", defaults.binary),
    config: routePart(route, "config", defaults.config),
    env: Object.freeze({ ...env }),
  });
}

function profileIdentity(profile) {
  const options = runtimeProfileOptions(profile);
  const session = nonEmptyString(options.runtimeSpec.sessionId, "profile.sessionId");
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
  if (binary !== undefined) nonEmptyString(binary, "binary");
  if (config !== undefined) nonEmptyString(config, "config");
  if (env !== undefined && (typeof env !== "object" || env === null || Array.isArray(env)))
    throw TypeError("env must be an environment object");

  const pool = runtimePool ?? createRuntimePool(poolOptions);
  const closePool = ownsPool ?? runtimePool === undefined;
  const defaults = Object.freeze({
    binary,
    config,
    env: env == null ? process.env : Object.freeze({ ...env }),
  });
  const leases = new Map();
  const managedEntries = new WeakMap();
  let closed = false;
  let closePromise;

  function releaseEntry(entry) {
    if (leases.get(entry.key) === entry) leases.delete(entry.key);
  }

  function closeEntry(entry) {
    if (entry.closePromise) return entry.closePromise;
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
    let resolved;
    if (routeForProfile) resolved = await routeForProfile(profile, request);
    if (resolved !== undefined && (typeof resolved !== "object" || resolved === null))
      throw TypeError("routeForProfile must return a route object");
    return normalizeRoute({ ...resolved, ...request.route }, defaults);
  }

  async function open(request = {}) {
    if (closed) throw managerError("RUNTIME_MANAGER_CLOSED");
    if (typeof request !== "object" || request === null || Array.isArray(request))
      throw TypeError("RuntimeManager.open expects an options object");
    optionalSignal(request.runtimeSignal);
    const profile = request.profile;
    const { options: normalized, session, identity } = profileIdentity(profile);
    const key = sessionKey(normalized.runtimeOwnerId, session);
    const existing = leases.get(key);
    if (existing) {
      if (existing.identity !== identity)
        throw managerError("RUNTIME_PROFILE_CONFLICT");
      throw managerError("RUNTIME_SESSION_BUSY");
    }
    if (leases.size >= maxSessions)
      throw managerError("RUNTIME_MANAGER_LIMIT");
    if (request.runtimeSignal?.aborted)
      throw managerError("RUNTIME_CANCELLED");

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
        const route = await resolveRoute(profile, {
          ...request,
          runtimeSignal,
        });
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
          await client.close().catch(() => {});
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
        ownerId: profile.ownerId,
        actorId: profile.actorId,
        revision: profile.revision,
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
    if (!previous || previous.closed)
      throw managerError("RUNTIME_UNKNOWN_LEASE");
    if (!options || typeof options !== "object" || Array.isArray(options))
      throw new TypeError("RuntimeManager.continue expects an options object");
    const profile = options.profile;
    const next = profileIdentity(profile);
    if (next.session !== previous.session || next.options.runtimeOwnerId !== managed.ownerId)
      throw managerError(
        "RUNTIME_CONTINUATION_SCOPE",
        "continuation must keep the same logical owner and session",
      );
    if (options.history !== undefined && options.transcript !== undefined)
      throw new TypeError("pass either continuation history or transcript, not both");
    const history = continuationHistory(
      options.transcript === undefined
        ? options.history
        : portableTranscriptToHistory(options.transcript),
    );
    const start = continuationStart(options.start);
    optionalSignal(options.runtimeSignal);
    if (options.route !== undefined && (typeof options.route !== "object" || options.route === null || Array.isArray(options.route)))
      throw new TypeError("continuation route must be an object");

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
    await closeEntry(previous);
    let managedNext;
    try {
      managedNext = await open(request);
      const routeSpec = next.options.runtimeSpec;
      const spec = {
        ...start,
        sessionId: routeSpec.sessionId,
        backend: routeSpec.backend,
        workspaceRef: routeSpec.workspaceRef,
        policyRef: routeSpec.policyRef,
        skills: routeSpec.skills,
        extensions: routeSpec.extensions,
        requiredCapabilities: routeSpec.requiredCapabilities,
        history,
      };
      for (const key of [
        "agentRef",
        "credentialRef",
        "model",
        "modelRef",
        "providerRef",
        "reasoningEffort",
        "modeId",
        "botRef",
        "extensionRevision",
        "tools",
      ]) {
        if (Object.hasOwn(routeSpec, key)) spec[key] = routeSpec[key];
        else delete spec[key];
      }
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

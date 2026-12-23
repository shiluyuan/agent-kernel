import { randomUUID } from "node:crypto";
import { runtimeProfileOptions } from "./runtime-profile.mjs";

const contextKind = "agent-kernel.runtime-route-context";
const maxText = 512;

function text(value, name) {
  if (typeof value !== "string" || !value.trim() || value.length > maxText)
    throw new TypeError(`Invalid runtime route ${name}`);
  return value;
}

function positiveInteger(value, name, maximum) {
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum)
    throw new RangeError(`Invalid runtime route ${name}`);
  return value;
}

/** Errors from admission, lease validation, and route lifecycle checks. */
export class RuntimeRouteError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "RuntimeRouteError";
    this.code = code;
  }
}

function routeError(code, message = code) {
  return new RuntimeRouteError(code, message);
}

function stable(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(value[key])}`)
    .join(",")}}`;
}

function profileInfo(profile) {
  const options = runtimeProfileOptions(profile);
  const spec = { ...options.runtimeSpec };
  // A session is lane affinity. It must not make identical route revisions
  // incompatible with another session.
  delete spec.sessionId;
  const routeKey = stable({
    ownerId: options.runtimeOwnerId,
    actorId: options.runtimeActorId,
    revision: options.runtimeRevision,
    runtimeSpec: spec,
  });
  return Object.freeze({
    profile,
    options,
    routeKey,
    sessionId: profile.runtimeSpec.sessionId,
  });
}

function samePrincipal(a, b) {
  return (
    a.options.runtimeOwnerId === b.options.runtimeOwnerId &&
    a.options.runtimeActorId === b.options.runtimeActorId
  );
}

function freezeLease(info, input) {
  return Object.freeze({
    ownerId: info.options.runtimeOwnerId,
    ...(info.options.runtimeActorId === undefined
      ? {}
      : { actorId: info.options.runtimeActorId }),
    ...(info.options.runtimeRevision === undefined
      ? {}
      : { revision: info.options.runtimeRevision }),
    sessionId: info.sessionId,
    executionId: text(input.executionId ?? randomUUID(), "executionId"),
    runId: text(input.runId ?? randomUUID(), "runId"),
    epoch: text(input.epoch ?? "0", "epoch"),
  });
}

function abortError(signal, fallback) {
  const reason = signal?.reason;
  if (reason instanceof Error) return reason;
  return fallback instanceof Error
    ? fallback
    : routeError("RUNTIME_CANCELLED");
}

function routeCallback(route, names, code) {
  for (const name of names)
    if (typeof route?.[name] === "function") return route[name].bind(route);
  return () => Promise.reject(routeError(code, `Route does not provide ${names[0]}`));
}

/**
 * Create a trusted in-process multiplexer for model and host-tool routes.
 *
 * This module does not proxy HTTP and does not choose credentials. The caller
 * supplies createRoute. Its callbacks receive an isolated lease context and
 * must honor context.signal before performing external side effects.
 */
export function createRouteMultiplexer({
  profile,
  createRoute,
  maxLanes = 64,
  maxPerSession = 1,
  signal,
} = {}) {
  if (typeof createRoute !== "function")
    throw new TypeError("createRoute must be a function");
  let current = profileInfo(profile);
  positiveInteger(maxLanes, "maxLanes", 4096);
  positiveInteger(maxPerSession, "maxPerSession", maxLanes);

  const lanes = new Map();
  const sessions = new Map();
  const executions = new Map();
  const draining = new Set();
  let closed = false;
  let closing;

  function ensureOpen() {
    if (closed) throw routeError("RUNTIME_CLOSED", "Route multiplexer is closed");
  }
  function ensureCurrent(lane, operation) {
    if (lane.state === "stale")
      throw routeError("RUNTIME_PROFILE_STALE", `Runtime profile is stale for ${operation}`);
    if (lane.state === "cancelled")
      throw routeError("RUNTIME_CANCELLED", `Lane was cancelled before ${operation}`);
    if (lane.state !== "open")
      throw routeError("RUNTIME_ROUTE_CLOSED", `Lane is closed before ${operation}`);
    if (lane.routeKey !== current.routeKey)
      throw routeError("RUNTIME_PROFILE_STALE", `Runtime profile is stale for ${operation}`);
  }
  function remove(lane) {
    lanes.delete(lane.id);
    const sessionLanes = sessions.get(lane.sessionId);
    if (sessionLanes) {
      sessionLanes.delete(lane);
      if (!sessionLanes.size) sessions.delete(lane.sessionId);
    }
    if (executions.get(lane.lease.executionId) === lane || executions.get(lane.lease.executionId) === lane.api)
      executions.delete(lane.lease.executionId);
  }
  function operationContext(lane, operation, operationId) {
    return Object.freeze({
      kind: contextKind,
      version: 1,
      laneId: lane.id,
      operation,
      operationId,
      lease: lane.lease,
      profile: lane.profile,
      signal: lane.controller.signal,
      assertActive() {
        ensureCurrent(lane, `${operation} callback`);
      },
    });
  }
  async function invoke(lane, operation, callback, input) {
    ensureCurrent(lane, operation);
    const operationId = randomUUID();
    const context = operationContext(lane, operation, operationId);
    const pending = Promise.resolve().then(() => callback(input, context));
    // A route may finish after cancellation. Keep that late rejection attached
    // so a provider error cannot become an unhandled process-level rejection.
    pending.catch(() => {});
    let onAbort;
    const aborted = lane.controller.signal.aborted
      ? Promise.reject(abortError(
          lane.controller.signal,
          routeError("RUNTIME_CANCELLED", `${operation} was cancelled`),
        ))
      : new Promise((_, reject) => {
          onAbort = () => reject(abortError(
            lane.controller.signal,
            routeError("RUNTIME_CANCELLED", `${operation} was cancelled`),
          ));
          lane.controller.signal.addEventListener("abort", onAbort, { once: true });
        });
    lane.operations.add(operationId);
    try {
      return await Promise.race([pending, aborted]);
    } finally {
      if (onAbort) lane.controller.signal.removeEventListener("abort", onAbort);
      lane.operations.delete(operationId);
    }
  }
  function closeRoute(lane, reason) {
    if (lane.routeClosed) return lane.routeClosed;
    if (!lane.route) {
      // Route setup may still be awaiting a provider. Mark the close now and
      // let open() dispose the provider as soon as the factory resolves.
      lane.closeRequested = reason;
      remove(lane);
      lane.routeClosed = Promise.resolve();
      return lane.routeClosed;
    }
    const cleanup = Promise.resolve()
      .then(() => lane.route?.close?.(reason, lane.context))
      .catch(() => {});
    // Release admission immediately. The provider cleanup may be slow, but a
    // stale/cancelled lane must not block an unrelated session or revision.
    remove(lane);
    lane.routeClosed = cleanup;
    draining.add(cleanup);
    cleanup.then(
      () => draining.delete(cleanup),
      () => draining.delete(cleanup),
    );
    return lane.routeClosed;
  }
  function invalidate(lane, state, cause) {
    if (lane.state === "closed" || lane.state === "cancelled" || lane.state === "stale")
      return (void closeRoute(lane, cause), Promise.resolve());
    lane.state = state;
    lane.controller.abort(cause);
    void closeRoute(lane, cause);
    return Promise.resolve();
  }

  async function open(input = {}) {
    ensureOpen();
    if (!input || typeof input !== "object") throw new TypeError("Invalid route lane");
    let info = current;
    if (input.profile !== undefined) {
      info = profileInfo(input.profile);
      if (info.routeKey !== current.routeKey)
        throw routeError("RUNTIME_PROFILE_STALE", "Lane profile does not match the active route revision");
      if (input.sessionId !== undefined && input.sessionId !== info.sessionId)
        throw routeError("RUNTIME_SCOPE_MISMATCH", "Lane session does not match its profile");
    } else if (input.sessionId !== undefined && input.sessionId !== current.sessionId) {
      info = profileInfo(current.profile.forSession(text(input.sessionId, "sessionId")));
    }
    const sessionId = info.sessionId;
    text(sessionId, "sessionId");
    if (lanes.size >= maxLanes) throw routeError("RUNTIME_BUSY", "Route multiplexer lane limit reached");
    const inSession = sessions.get(sessionId);
    if (inSession && inSession.size >= maxPerSession)
      throw routeError("RUNTIME_SESSION_BUSY", "A lane already owns this session");
    const lease = freezeLease(info, input);
    if (executions.has(lease.executionId))
      throw routeError("RUNTIME_EXECUTION_EXISTS", "Execution lease already exists");
    const lane = {
      id: randomUUID(),
      routeKey: info.routeKey,
      profile: info.profile,
      sessionId,
      lease,
      state: "open",
      operations: new Set(),
      controller: new AbortController(),
      route: null,
      context: null,
      routeClosed: null,
      closeRequested: null,
      api: null,
    };
    lane.context = Object.freeze({
      kind: contextKind,
      version: 1,
      laneId: lane.id,
      lease,
      profile: lane.profile,
      signal: lane.controller.signal,
      assertActive() {
        ensureCurrent(lane, "route setup");
      },
    });
    lanes.set(lane.id, lane);
    executions.set(lease.executionId, lane);
    if (!inSession) sessions.set(sessionId, new Set([lane]));
    else inSession.add(lane);
    try {
      lane.route = await createRoute({
        laneId: lane.id,
        lease,
        profile: lane.profile,
        signal: lane.controller.signal,
        context: lane.context,
      });
      if (!lane.route || typeof lane.route !== "object")
        throw new TypeError("createRoute must return a route object");
      if (lane.closeRequested) {
        await Promise.resolve(lane.route.close?.(lane.closeRequested, lane.context)).catch(() => {});
        throw lane.closeRequested;
      }
      ensureCurrent(lane, "route setup");
    } catch (e) {
      lane.state = "closed";
      lane.controller.abort(e);
      remove(lane);
      throw e;
    }
    const model = routeCallback(lane.route, ["request", "modelRequest"], "RUNTIME_MODEL_UNAVAILABLE");
    const tool = routeCallback(lane.route, ["invokeTool", "toolCallback"], "RUNTIME_TOOL_UNAVAILABLE");
    const api = {
      id: lane.id,
      lease,
      profile: lane.profile,
      get state() {
        return lane.state;
      },
      get signal() {
        return lane.controller.signal;
      },
      request: (request) => invoke(lane, "model", model, request),
      invokeTool: (request) => invoke(lane, "tool", tool, request),
      modelRequest: (request) => invoke(lane, "model", model, request),
      toolCallback: (request) => invoke(lane, "tool", tool, request),
      dispatch(operation, request) {
        if (operation === "model") return invoke(lane, "model", model, request);
        if (operation === "tool") return invoke(lane, "tool", tool, request);
        throw routeError("RUNTIME_OPERATION_INVALID", `Unsupported route operation ${operation}`);
      },
      assertActive: () => ensureCurrent(lane, "lane operation"),
      cancel(reason = "cancelled") {
        if (lane.state === "cancelled" || lane.state === "closed" || lane.state === "stale")
          return lane.routeClosed ?? Promise.resolve();
        const cause = reason instanceof Error ? reason : routeError("RUNTIME_CANCELLED", String(reason));
        lane.state = "cancelled";
        lane.controller.abort(cause);
        const routeCancel = lane.route?.cancel;
        if (typeof routeCancel === "function")
          void Promise.resolve(routeCancel(cause, lane.context)).catch(() => {});
        return closeRoute(lane, cause);
      },
      close(reason = "closed") {
        if (lane.state !== "stale" && lane.state !== "cancelled") lane.state = "closed";
        const cause = reason instanceof Error ? reason : routeError("RUNTIME_ROUTE_CLOSED", String(reason));
        lane.controller.abort(cause);
        return closeRoute(lane, cause);
      },
    };
    lane.api = Object.freeze(api);
    // Keep internal maps on mutable lane records. Public callers receive the
    // frozen API object, while lifecycle code can still update lane state.
    return lane.api;
  }

  async function rotate(nextProfile) {
    ensureOpen();
    const next = profileInfo(nextProfile);
    if (!samePrincipal(current, next))
      throw routeError("RUNTIME_OWNER_MISMATCH", "Route revision cannot change owner or actor");
    if (next.routeKey === current.routeKey) {
      current = next;
      return;
    }
    current = next;
    const stale = [...lanes.values()];
    await Promise.all(stale.map((lane) => invalidate(
      lane,
      "stale",
      routeError("RUNTIME_PROFILE_STALE", "Runtime profile revision changed"),
    )));
  }
  async function close() {
    if (closing) return closing;
    closed = true;
    const all = [...lanes.values()];
    const reason = routeError("RUNTIME_CLOSED", "Route multiplexer is closed");
    const pending = all.map((lane) =>
        lane.api ? lane.api.close(reason) : invalidate(lane, "closed", reason),
    );
    closing = Promise.all([...pending, ...draining]).then(() => undefined);
    if (signal) signal.removeEventListener("abort", onAbort);
    return closing;
  }
  function onAbort() {
    void close();
  }
  if (signal !== undefined) {
    if (!(signal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal");
    if (signal.aborted) void close();
    else signal.addEventListener("abort", onAbort, { once: true });
  }

  return Object.freeze({
    open,
    openLane: open,
    rotate,
    updateProfile: rotate,
    dispatch(laneOrId, operation, request) {
      const raw = typeof laneOrId === "string"
        ? lanes.get(laneOrId)
        : lanes.get(laneOrId?.id);
      if (!raw?.api)
        return Promise.reject(routeError("RUNTIME_LANE_NOT_FOUND", "Unknown route lane"));
      return raw.api.dispatch(operation, request);
    },
    cancel(laneOrId, reason) {
      const raw = typeof laneOrId === "string"
        ? lanes.get(laneOrId)
        : lanes.get(laneOrId?.id);
      if (!raw?.api)
        return Promise.reject(routeError("RUNTIME_LANE_NOT_FOUND", "Unknown route lane"));
      return raw.api.cancel(reason);
    },
    close,
    get profile() {
      return current.profile;
    },
    get closed() {
      return closed;
    },
    get size() {
      return lanes.size;
    },
    getLane(id) {
      const lane = lanes.get(id);
      return lane?.api ?? null;
    },
    stats() {
      return {
        active: lanes.size,
        closed,
        routeRevision: current.options.runtimeRevision,
        lanes: [...lanes.values()].map((lane) => ({
          id: lane.id,
          sessionId: lane.sessionId,
          executionId: lane.lease.executionId,
          state: lane.state,
          operations: lane.operations.size,
        })),
      };
    },
  });
}

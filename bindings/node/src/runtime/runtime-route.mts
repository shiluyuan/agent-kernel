import { controller as policyController, identifier, wire } from "./runtime-connection.mjs";
import { interruptible } from "../host-callback.mjs";
import { hashCanonical } from "../canonical-json.mjs";
import { randomUUID } from "node:crypto";
import { profileInfo, type RuntimeProfile, type RuntimeProfileInfo } from "./runtime-profile.mjs";

type RouteContext = Record<string, unknown> & { signal: AbortSignal; operation?: string };
type RouteMethod = (...args: unknown[]) => unknown;
type RouteAdapter = Record<string, RouteMethod | unknown> & {
  close?: (cause?: unknown, context?: RouteContext) => unknown;
  cancel?: (cause?: unknown, context?: RouteContext) => unknown;
};
type RouteLaneInput = {
  profile?: RuntimeProfile;
  sessionId?: string;
  executionId?: string;
  runId?: string;
  epoch?: string;
};
type RouteMuxOptions = {
  profile: RuntimeProfile;
  createRoute: (setup: { laneId: string; lease: Record<string, string>; profile: RuntimeProfile; signal: AbortSignal; context: RouteContext }) => Promise<RouteAdapter> | RouteAdapter;
  maxLanes?: number;
  maxPerSession?: number;
  signal?: AbortSignal;
};
type Lane = {
  id: string;
  lease: Record<string, string>;
  controller: AbortController;
  token: unknown;
  state: string;
  context: RouteContext;
  route?: RouteAdapter;
  cause?: unknown;
  cleanup?: Promise<void>;
  api?: RouteLaneApi;
};
type RouteLaneApi = Record<string, any> & {
  id: string;
  lease: Record<string, string>;
  profile: RuntimeProfile;
  signal: AbortSignal;
  state: string;
  dispatch: (operation: string, input?: unknown) => Promise<unknown>;
  assertActive: () => void;
  cancel: (reason?: unknown) => Promise<void>;
  close: (reason?: unknown) => Promise<void>;
};
type RouteDescription = RuntimeProfileInfo & {
  binding: [string, string];
};
type LeaseField = "executionId" | "runId" | "epoch";

const text = (value: unknown, key: string): string => identifier(value, "Invalid runtime route " + key);

/** Errors from admission, lease validation, and route lifecycle checks. */
export class RuntimeRouteError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.name = "RuntimeRouteError";
    this.code = code;
  }
}

function describe(profile: RuntimeProfile, opaque: (value: unknown) => string): RouteDescription {
  const info = profileInfo(profile);
  const { sessionId, ...route } = info.profile.runtimeSpec;
  const { ownerId, actorId } = info.identity;
  return { ...info, binding: [opaque([ownerId, actorId]), opaque([info.identity, route])] };
}

function freezeLease({ identity, sessionId }: RuntimeProfileInfo, input: RouteLaneInput): Record<string, string> {
  const lease = Object.fromEntries(
    Object.entries({ ...identity, sessionId }).filter(([, value]) => typeof value === "string"),
  ) as Record<string, string>;
  for (const field of ["executionId", "runId", "epoch"] as const)
    lease[field] = text(input[field] ?? (field === "epoch" ? "0" : randomUUID()), field);
  return Object.freeze(lease);
}

function routeCallback(route: RouteAdapter | undefined, names: readonly string[], code: string): RouteMethod {
  for (const name of names)
    if (typeof route?.[name] === "function") return (route[name] as RouteMethod).bind(route);
  return () => Promise.reject(new RuntimeRouteError(code, `Route does not provide ${names[0]}`));
}

/** Host callbacks receive an isolated lease and must honor context.signal
 * before performing side effects. Credentials stay with the route factory. */
export function createRouteMultiplexer({
  profile,
  createRoute,
  maxLanes = 64,
  maxPerSession = 1,
  signal,
}: RouteMuxOptions) {
  if (typeof createRoute !== "function")
    throw new TypeError("createRoute must be a function");
  const salt = randomUUID();
  const opaque = (value: unknown): string => hashCanonical([salt, value]);
  let current = describe(profile, opaque);
  const contract = wire().route;
  const contractError = (entry: unknown): RuntimeRouteError => {
    const [code, message] = entry as [string, string];
    return new RuntimeRouteError(code, message);
  };

  const step = policyController("lanes", "", (code, message) => new RuntimeRouteError(code, message));
  step("init", [maxLanes, maxPerSession].map(n => Number.isSafeInteger(n) ? n : null));
  let { generation } = step("bind", current.binding);
  const lanes = new Map<string, Lane>(), draining = new Set<Promise<void>>();
  let closing: Promise<void> | undefined;

  function ensureCurrent(lane: Lane, operation: string): void {
    if (lane.state === "open") return;
    const [code, message] = contract.states[lane.state];
    throw new RuntimeRouteError(code, message + operation);
  }

  async function invoke(lane: Lane, operation: string, callback: RouteMethod, input: unknown): Promise<unknown> {
    ensureCurrent(lane, operation);
    const context = Object.freeze({
      ...lane.context,
      operation,
      operationId: randomUUID(),
      assertActive: () => ensureCurrent(lane, operation + " callback"),
    });
    step("begin", lane.token);
    try {
      return await interruptible(context.signal, () => callback(input, context));
    } finally {
      step("end", lane.token);
    }
  }

  // Detach the whole generation before any synchronous abort listener can
  // re-enter open(), close() or rotate(). Never wait on a stalled factory.
  function detach(batch: Lane[], state: string, cause: unknown): void {
    for (const lane of batch) {
      lanes.delete(lane.id);
      lane.state = state;
      lane.cause = cause;
      if (!lane.route) continue;
      const notify = (key: "cancel" | "close"): Promise<void> => Promise.resolve()
        .then(() => (lane.route as any)[key]?.(cause, lane.context))
        .catch(() => {});
      if (state === "cancelled") void notify("cancel");
      const cleanup = notify("close");
      lane.cleanup = cleanup;
      draining.add(cleanup);
      cleanup.then(() => draining.delete(cleanup));
    }
    for (const lane of batch) lane.controller.abort(cause);
  }

  function release(lane: Lane, state: string, reason: unknown): Promise<void> {
    if (lane.state === "open") {
      const [code] = contract.states[state];
      const cause = reason instanceof Error ? reason : new RuntimeRouteError(code, String(reason));
      if (step("release", lane.token)) detach([lane], state, cause);
    }
    return lane.cleanup ?? Promise.resolve();
  }

  async function open(input: RouteLaneInput = {}): Promise<RouteLaneApi> {
    if (closing) throw contractError(contract.closed);
    if (!input || typeof input !== "object") throw new TypeError("Invalid route lane");
    const epoch = generation;
    const { profile, sessionId } = input;
    let info = current;
    if (profile !== undefined) info = describe(profile, opaque);
    else if (sessionId !== undefined && sessionId !== current.sessionId)
      info = describe(current.profile.forSession(text(sessionId, "sessionId")), opaque);
    const lease = freezeLease(info, input);
    const id = randomUUID(), controller = new AbortController();
    const lane: Lane = { id, lease, controller, token: [id, epoch], state: "open", context: {} as RouteContext };
    const setup = {
      laneId: id, lease, profile: info.profile, signal: controller.signal,
    };
    lane.context = Object.freeze({
      ...contract.context, ...setup,
      assertActive: () => ensureCurrent(lane, "route setup"),
    });
    step("reserve", [
      epoch, info.binding[1],
      sessionId === undefined || sessionId === info.sessionId,
      { id, session: opaque(info.sessionId), execution: opaque(lease.executionId) },
    ]);
    lanes.set(id, lane);
    try {
      await interruptible(controller.signal, async () => {
        const route = await createRoute({ ...setup, context: lane.context });
        if (!route || typeof route !== "object")
          throw new TypeError("createRoute must return a route object");
        if (lane.state === "open") lane.route = route;
        else await route.close?.(lane.cause, lane.context);
      });
      ensureCurrent(lane, "route setup");
      const methods: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      const dispatch = new Map<string, (input: unknown) => Promise<unknown>>();
      for (const [kind, names, code] of contract.operations) {
        const callback = routeCallback(lane.route, names, code);
        const call = (input: unknown) => invoke(lane, kind, callback, input);
        for (const name of names) methods[name] = call;
        dispatch.set(kind, call);
      }
      ensureCurrent(lane, "route setup");
      lane.api = Object.freeze({
        id, lease, profile: info.profile, signal: controller.signal, ...methods,
        get state() { return lane.state; },
        dispatch(operation, input) {
          const call = dispatch.get(operation);
          if (call) return call(input);
          throw new RuntimeRouteError("RUNTIME_OPERATION_INVALID", `Unsupported route operation ${operation}`);
        },
        assertActive: () => ensureCurrent(lane, "lane operation"),
        cancel: (reason = "cancelled") => release(lane, "cancelled", reason),
        close: (reason = "closed") => release(lane, "closed", reason),
      });
      return lane.api;
    } catch (error) {
      void release(lane, "closed", error);
      throw error;
    }
  }

  async function rotate(nextProfile: RuntimeProfile): Promise<void> {
    if (closing) throw contractError(contract.closed);
    const next = describe(nextProfile, opaque);
    const change = step("replace", next.binding);
    generation = change.generation;
    current = next;
    if (change.detach)
      detach(change.detach.map((id: string) => lanes.get(id)).filter((lane: Lane | undefined): lane is Lane => !!lane),
        "stale", contractError(contract.rotation));
  }

  function close() {
    if (closing) return closing;
    generation = step("close").generation;
    closing = Promise.resolve().then(async () => { await Promise.all(draining); });
    signal?.removeEventListener("abort", close);
    detach([...lanes.values()], "closed", contractError(contract.closed));
    return closing;
  }
  if (signal !== undefined) {
    if (!(signal instanceof AbortSignal)) throw new TypeError("signal must be an AbortSignal");
    if (signal.aborted) void close();
    else signal.addEventListener("abort", close, { once: true });
  }

  function forward(lane: string | RouteLaneApi, method: string, args: unknown[]): Promise<unknown> {
    const api = lanes.get(typeof lane === "string" ? lane : lane?.id)?.api;
    if (!api) return Promise.reject(contractError(contract.missing));
    return api[method](...args) as Promise<unknown>;
  }

  return Object.freeze({
    open,
    openLane: open,
    rotate,
    updateProfile: rotate,
    dispatch: (lane: string | RouteLaneApi, ...args: unknown[]) => forward(lane, "dispatch", args),
    cancel: (lane: string | RouteLaneApi, ...args: unknown[]) => forward(lane, "cancel", args),
    close,
    get profile() { return current.profile; },
    get closed() { return !!closing; },
    get size() { return lanes.size; },
    getLane: (id: string) => lanes.get(id)?.api ?? null,
    stats() {
      const stats = step("stats");
      for (const item of stats.lanes) {
        const lane = lanes.get(item.id);
        if (!lane) continue;
        const { sessionId, executionId } = lane.lease;
        Object.assign(item, { sessionId, executionId });
      }
      return { ...stats, routeRevision: current.identity.revision };
    },
  });
}

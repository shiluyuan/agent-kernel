import { sourceError } from "./contracts.generated.mjs";
import { fail, id, json } from "./store-values.mjs";
import { allowed } from "./workspace-validation.mjs";
import { recovery } from "./supervisor-recovery.mjs";
import { managedRegistry } from "./supervisor-capabilities.mjs";
import { deliveryChecks } from "./supervisor-checks.mjs";

const inputs = {
  readRunMetrics: ["runId"],
  reconcileRun: ["runId"],
  checkDelivery: ["runId"],
  listCapabilities: [],
  setCapability: ["id", "kind", "enabled", "stopActive", "revision"],
  draftSkill: ["runId", "proposal", "clientRequestId"],
  readSkillDraft: ["draftId"],
  reviewSkill: ["draftId", "revision", "approve"],
};
export const supervisorMethods = new Set(Object.keys(inputs));
const milestones = new Set([
  "execution.prepared",
  "run.input_accepted",
  "usage.observed",
  "tool.completed",
  "run.closed",
]);
export function createWorkspaceSupervisor(options) {
  const { store, authorize, createKernelTelemetry, telemetryOptions, warn } = options;
  if (!store?.supervisor || typeof authorize !== "function")
    throw TypeError("Workspace store and supervisor permissions required");
  for (const fn of [
    createKernelTelemetry,
    telemetryOptions,
    warn,
    options.lookupReceipt,
    options.allowTool,
    options.effectKey,
    options.extensions,
    options.requirements,
  ])
    if (fn !== undefined && typeof fn !== "function")
      throw TypeError("Invalid supervisor callback");
  const permit = async (s, action, p) =>
    (await authorize({ ...s }, action, structuredClone(p))) === true;
  const guard = async (s, action, p) => {
    if (!(await permit(s, action, p))) fail("DENIED");
  };
  function notify(code) {
    try {
      Promise.resolve(warn?.(code)).catch(() => {});
    } catch {}
  }
  const tools = recovery(options, guard, notify);
  const checks = deliveryChecks(options, guard);
  const registry = managedRegistry(options.extensions, guard, permit);
  function principal(s) {
    return { ownerId: id(s.ownerId), actorId: id(s.actorId), sessionId: id(s.sessionId) };
  }
  return {
    usesStore: (candidate) => candidate === store,
    protectTool: tools.protectTool,
    bindCapabilities: (s, p) => registry.bindCapabilities(principal(s), p),
    requireDelivery: (s, runId) => checks.requireDelivery(principal(s), runId),
    clientOptions(lease, settings, client) {
      if (!createKernelTelemetry) return client;
      let trace, hooks;
      try {
        const options = telemetryOptions?.({ ...lease }, settings.execution.model) ?? {};
        trace = createKernelTelemetry({ ...options, model: settings.execution.model });
        hooks = trace.wrap(client);
      } catch {
        notify("metrics_unavailable");
        return client;
      }
      let first = false,
        failureCode = null;
      return {
        ...client,
        ...hooks,
        async commitEvent(event, signal) {
          const result = await hooks.commitEvent(event, signal);
          try {
            // Legacy host records can omit both version and scope. Session
            // messages and diagnostics cannot set a run's first text or cause.
            if (event.scope === "session" || sourceError(event, lease, true))
              return result;
            if (
              event.type === "diagnostic" &&
              /^answer\.incomplete\.(length|budget|context|turns)$/.test(event.data.code)
            )
              failureCode = event.data.code;
            if (event.type === "run.closed") {
              if (event.data.cleanup !== "confirmed") failureCode = "cleanup_unconfirmed";
              else if (
                !failureCode &&
                ["failed", "interrupted", "cancelled"].includes(event.data.outcome)
              )
                failureCode = event.data.outcome;
            }
            const body =
              !first &&
              ["message.delta", "message.completed"].includes(event.type) &&
              event.data.role === "assistant" &&
              (event.data.phase == null || event.data.phase === "final_answer") &&
              typeof event.data.text === "string" && event.data.text.trim();
            if (
              body ||
              milestones.has(event.type) ||
              (failureCode && event.type === "diagnostic")
            ) {
              if (body) first = true;
              await store.supervisor.recordMetrics(lease, {
                ...trace.snapshot(),
                failureCode,
              });
            }
          } catch {
            notify("metrics_unavailable");
          }
          return result;
        },
      };
    },
    async call(scope, method, input) {
      if (!Object.hasOwn(inputs, method)) fail("NOT_FOUND");
      const s = principal(scope),
        p = structuredClone(input);
      allowed(p, ["sessionId", ...inputs[method]]);
      if (s.sessionId !== p.sessionId) fail("DENIED");
      if (Buffer.byteLength(json(p)) > 65536) fail("TOO_LARGE");
      if (inputs[method].includes("runId")) id(p.runId, true);
      await guard(s, method, p);
      let result;
      switch (method) {
        case "readRunMetrics":
          result = await store.supervisor.metrics(s, p.runId);
          break;
        case "checkDelivery":
          result = await checks.checkDelivery(s, p.runId);
          break;
        case "reconcileRun":
          result = await tools.reconcileRun(s, p);
          break;
        case "listCapabilities":
        case "setCapability":
          result = await registry[method](s, p);
          break;
        default:
          result = await checks[method](s, p);
      }
      await guard(s, method, p);
      return result;
    },
  };
}

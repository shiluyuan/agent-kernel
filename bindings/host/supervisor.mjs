import { sourceError } from "./contracts.generated.mjs";
import { fail, id, json } from "./storage/store-values.mjs";
import { accessPolicy, allowed } from "./workspace-validation.mjs";
import { recovery } from "./supervisor-recovery.mjs";
import { managedRegistry } from "./supervisor-capabilities.mjs";
import { deliveryChecks } from "./supervisor-checks.mjs";
import { decide } from "./rust-policy.mjs";
import { observe } from "./decisions.mjs";
const routes = decide("ledger", "supervisor", null);
export const supervisorMethods = new Set(Object.keys(routes));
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
    const { permits, guard } = accessPolicy(authorize);
    function notify(code) {
        try {
            Promise.resolve(warn?.(code)).catch(() => { });
        }
        catch { }
    }
    const tools = recovery(options, guard, notify);
    const checks = deliveryChecks(options, guard);
    const registry = managedRegistry(options.extensions, guard, permits);
    const handlers = {
        registry, checks, tools,
        metrics: { readRunMetrics: (s, p) => store.supervisor.metrics(s, p.runId) },
        delivery: { checkDelivery: (s, p) => checks.checkDelivery(s, p.runId) },
    };
    function principal(s) {
        return { ownerId: id(s.ownerId), actorId: id(s.actorId), sessionId: id(s.sessionId) };
    }
    return {
        usesStore: (candidate) => candidate === store,
        protectTool: tools.protectTool,
        bindCapabilities: (s, p) => registry.bindCapabilities(principal(s), p),
        requireDelivery: (s, runId) => checks.requireDelivery(principal(s), runId),
        clientOptions(lease, settings, client) {
            if (!createKernelTelemetry)
                return client;
            let trace, hooks;
            try {
                const options = telemetryOptions?.({ ...lease }, settings.execution.model) ?? {};
                trace = createKernelTelemetry({ ...options, model: settings.execution.model });
                hooks = trace.wrap(client);
            }
            catch {
                notify("metrics_unavailable");
                return client;
            }
            let first = false, failureCode = null;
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
                        const change = observe(event, failureCode, first);
                        failureCode = change.failure;
                        first ||= change.first;
                        if (change.snapshot) {
                            await store.supervisor.recordMetrics(lease, {
                                ...trace.snapshot(),
                                failureCode,
                            });
                        }
                    }
                    catch {
                        notify("metrics_unavailable");
                    }
                    return result;
                },
            };
        },
        async call(scope, method, input) {
            if (!Object.hasOwn(routes, method))
                fail("NOT_FOUND");
            const { fields, target } = routes[method];
            const s = principal(scope), p = structuredClone(input);
            allowed(p, ["sessionId", ...fields]);
            if (s.sessionId !== p.sessionId)
                fail("DENIED");
            if (Buffer.byteLength(json(p)) > 65536)
                fail("TOO_LARGE");
            if (fields.includes("runId"))
                id(p.runId, true);
            await guard(s, method, p);
            const result = await handlers[target][method](s, p);
            await guard(s, method, p);
            return result;
        },
    };
}
//# sourceMappingURL=supervisor.mjs.map
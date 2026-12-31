// Shared by runtime admission and the Host's private resume fingerprint.
// Follow model::resolve and Config::admit. Authorization stays in the worker.
// Never expose the private route, credentials or environment to Wasm.
import { decide } from "../rust-policy.mjs";
export const steeringKeys = Object.freeze([
    "AGENT_KERNEL_DSH_STEER_PORT",
    "AGENT_KERNEL_DSH_STEER_TOKEN",
]);
function lookup(table, key) {
    if (key != null && table && Object.hasOwn(table, key))
        return table[key];
}
// Only the backend, public effort levels and field-presence flags leave
// the JS projection. Rust selects the source of each private value.
export function routePlan(spec) {
    return decide("routing", "route", {
        backend: typeof spec.backend === "string" ? spec.backend : "",
        agent: spec.agentRef != null,
        modelRef: spec.modelRef != null,
        model: spec.model != null,
    });
}
function modelBinding(config, spec, selector) {
    if (!selector) {
        if (spec.reasoningEffort != null)
            throw TypeError("reasoningEffort requires a model");
        return null;
    }
    const requested = spec[selector];
    const profile = lookup(config.modelProfiles, requested);
    const effort = spec.reasoningEffort;
    const defaultEffort = profile?.defaultReasoningEffort;
    const supported = profile?.reasoningEfforts;
    if ((effort != null && typeof effort !== "string") ||
        (defaultEffort != null && typeof defaultEffort !== "string") ||
        (supported !== undefined &&
            (!Array.isArray(supported) || !supported.every((value) => typeof value === "string"))))
        throw TypeError("Invalid reasoning effort configuration");
    const source = decide("routing", "model", {
        profile: profile?.model != null,
        provider: spec.providerRef != null,
        defaultProvider: profile?.gateway != null,
        effort,
        defaultEffort,
        supported,
    });
    const provider = source.provider === "request" ? spec.providerRef : profile?.gateway;
    return {
        model: source.model === "profile" ? profile.model : requested,
        reasoningEffort: source.effort === "request" ? effort : (defaultEffort ?? null),
        provider: provider ?? null,
        gateway: lookup(config.modelGateways, provider) ?? null,
    };
}
export function runtimeBinding(config, spec, plan = routePlan(spec)) {
    const selected = lookup(config[plan.table], plan.table === "backends" ? spec.backend : spec.agentRef);
    const program = plan.table === "bridgeAgents" ? selected?.program : selected;
    const model = modelBinding(config, spec, plan.selector);
    const gateway = model?.gateway;
    const names = new Set(program?.inheritEnv ?? []);
    for (const name of gateway?.inheritEnv ?? [])
        names.add(name);
    const credentials = lookup(config.credentials, spec.credentialRef);
    for (const name of credentials ?? [])
        names.add(name);
    for (const name of lookup(config.credentials, gateway?.credentialRef) ?? [])
        names.add(name);
    // Config::prepare maps apiKeyEnv into a backend-specific destination.
    // Its source is an account input but is not itself inherited for steering.
    const steering = steeringKeys.some((name) => names.has(name) || program?.env?.[name] !== undefined || gateway?.env?.[name] !== undefined);
    const apiKeySource = plan.mapApiKey && gateway?.apiKeyEnv;
    const policy = lookup(config.policies, spec.policyRef);
    const resolved = !!(program &&
        policy &&
        (spec.credentialRef == null || credentials) &&
        (model?.provider == null || gateway));
    return { selected, program, policy, model, names, apiKeySource, steering, resolved };
}
//# sourceMappingURL=runtime-binding.mjs.map
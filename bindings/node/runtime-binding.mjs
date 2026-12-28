// Shared by runtime admission and the Host's private resume fingerprint.
// Follow model::resolve and Config::admit. Authorization stays in the worker.
// Never return this projection to callers or pass its contents into Wasm.
export const steeringKeys = Object.freeze([
  "AGENT_KERNEL_DSH_STEER_PORT",
  "AGENT_KERNEL_DSH_STEER_TOKEN",
]);

function lookup(table, key) {
  if (key != null && table && Object.hasOwn(table, key)) return table[key];
}

function modelBinding(config, spec) {
  const requested = spec.modelRef ?? spec.model;
  if (requested == null) return null;
  const profile = lookup(config.modelProfiles, requested);
  const provider = spec.providerRef ?? profile?.gateway;
  return {
    model: profile?.model ?? requested,
    reasoningEffort: spec.reasoningEffort ?? profile?.defaultReasoningEffort ?? null,
    provider: provider ?? null,
    gateway: lookup(config.modelGateways, provider) ?? null,
  };
}

export function runtimeBinding(config, spec) {
  const bridge = spec.backend === "bridge-v1";
  const selected = bridge
    ? lookup(config.bridgeAgents, spec.agentRef)
    : spec.agentRef != null
      ? lookup(config.acpAgents, spec.agentRef)
      : lookup(config.backends, spec.backend);
  const program = bridge ? selected?.program : selected;
  const model = modelBinding(config, spec);
  const gateway = model?.gateway;
  const names = new Set(program?.inheritEnv ?? []);
  for (const name of gateway?.inheritEnv ?? []) names.add(name);
  const credentials = lookup(config.credentials, spec.credentialRef);
  for (const name of credentials ?? []) names.add(name);
  for (const name of lookup(config.credentials, gateway?.credentialRef) ?? []) names.add(name);
  // Config::prepare maps apiKeyEnv into a backend-specific destination.
  // Its source is an account input but is not itself inherited for steering.
  const steering = steeringKeys.some((name) =>
    names.has(name) || program?.env?.[name] !== undefined || gateway?.env?.[name] !== undefined,
  );
  const apiKeySource = ["codex", "dsh", "claude"].includes(spec.backend) && gateway?.apiKeyEnv;
  const policy = lookup(config.policies, spec.policyRef);
  const resolved = !!(program && policy && (spec.credentialRef == null || credentials) &&
    (model?.provider == null || gateway));
  return { selected, program, policy, model, names, apiKeySource, steering, resolved };
}

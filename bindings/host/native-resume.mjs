// Only the authenticated host selects a native route. Do not put credentials,
// environment values or expanded instructions in a lease, event or receipt.
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { policy } from "./rust-policy.mjs";
import { digest, fail, id, key, scope } from "./store-values.mjs";

// Match model::resolve, including legacy model aliases and gateway overrides.
// Keep this projection private. Neither the configuration nor environment
// values are sent to Wasm, persisted in the ledger or returned in an error.
function modelBinding(config, spec, names) {
  const requested = spec.modelRef ?? spec.model;
  if (requested == null) return null;
  const profiles = config.modelProfiles ?? {};
  const profile = Object.hasOwn(profiles, requested) ? profiles[requested] : null;
  const provider = spec.providerRef ?? profile?.gateway;
  const gateways = config.modelGateways ?? {};
  let gateway = null;
  if (provider != null) {
    if (!Object.hasOwn(gateways, provider)) fail();
    gateway = gateways[provider];
    for (const name of gateway.inheritEnv ?? []) names.add(name);
    if (gateway.credentialRef != null)
      for (const name of config.credentials?.[gateway.credentialRef] ?? []) names.add(name);
    // Config::prepare also reads this source independently of inheritEnv.
    if (gateway.apiKeyEnv && ["codex", "dsh", "claude"].includes(spec.backend))
      names.add(gateway.apiKeyEnv);
  }
  return {
    model: profile?.model ?? requested,
    reasoningEffort: spec.reasoningEffort ?? profile?.defaultReasoningEffort ?? null,
    provider: provider ?? null,
    gateway,
  };
}

// Clients without a configuration file supply their own service/account
// generation via resumeRevision.
async function route(client, spec) {
  if (!client.config) return digest(JSON.parse(JSON.stringify(client.env ?? {})));
  try {
    const config = JSON.parse(await readFile(client.config, "utf8"));
    const selected =
      spec.backend === "bridge-v1"
        ? config.bridgeAgents[spec.agentRef]
        : spec.agentRef
          ? config.acpAgents[spec.agentRef]
          : config.backends[spec.backend];
    const program = spec.backend === "bridge-v1" ? selected.program : selected;
    const names = new Set(program.inheritEnv ?? []);
    if (spec.credentialRef)
      for (const name of config.credentials[spec.credentialRef]) names.add(name);
    const model = modelBinding(config, spec, names);
    // DSH steering grants are per execution. They do not identify the engine
    // account, and retaining their values would block every subsequent turn.
    if (spec.backend === "dsh") {
      for (const name of ["AGENT_KERNEL_DSH_STEER_PORT", "AGENT_KERNEL_DSH_STEER_TOKEN"]) {
        names.delete(name);
        if (program.env) delete program.env[name];
        if (model?.gateway?.env) delete model.gateway.env[name];
      }
    }
    const inherited = [...names].sort().map((name) => [name, client.env[name] ?? null]);
    const workspace = await realpath(config.workspaces[spec.workspaceRef]);
    const policy = config.policies[spec.policyRef];
    if (!policy) fail();
    // Other engines, workspaces, policies and global timeouts can change
    // independently without invalidating this session's verified route.
    const inputs = [workspace, selected, policy, inherited];
    // An old model binding has no proof of which wire model or gateway ran.
    // Preserve existing bindings only for routes without a model selector.
    if (model) inputs.push(model);
    return digest(inputs);
  } catch {
    // JSON parser errors can contain raw config fragments.
    fail("DENIED");
  }
}

export async function bindRuntime(settings, sessionId, trusted) {
  const { resume, resetNativeSession } = settings;
  if (
    (resume !== undefined && typeof resume !== "boolean") ||
    (resetNativeSession !== undefined && typeof resetNativeSession !== "boolean")
  )
    fail();
  // Check the same snapshot we dispatch, including while waiting on a lease.
  const execution = structuredClone(settings.execution);
  const plan = execution.contextPlan;
  const source = policy().session_source(
    resume === true,
    resetNativeSession === true,
    execution.nativeSessionId !== undefined || plan?.previous !== undefined,
    execution.history !== undefined,
    plan !== undefined,
    !trusted || plan === undefined || plan?.actorId === trusted.actorId,
  );
  if (source === 1) fail();
  if (source !== 2) fail("CONFLICT");
  const client = settings.clientOptions ?? {};
  if (!resume && !client.runtimePool) return { settings: { ...settings, execution } };

  const clientOptions = { ...client };
  if (client.config || client.env || client.runtimePool)
    clientOptions.env = { ...(client.env ?? process.env) };
  const actor = trusted?.actorId ?? null;
  const revisions = [settings.resumeRevision, trusted?.submission.receipt.configRevision].map(
    (v) => (v === undefined ? null : id(v)),
  );
  const revision = revisions.some((v) => v !== null) ? digest(revisions) : undefined;
  const { attachments: _, history: _history, ...identity } = execution;
  if (client.runtimePool) {
    if (plan)
      identity.contextPlan = { actorId: plan.actorId, bindingRevision: plan.bindingRevision };
    clientOptions.runtimeSpec = { ...identity, sessionId };
    clientOptions.runtimeActorId = actor ?? undefined;
    clientOptions.runtimeRevision = revision;
  }
  const bound = { ...settings, clientOptions, execution };
  if (!resume) return { settings: bound };
  // The three built-in runtimes check requirements before each turn.
  // A continuation can additionally request native-resume on the same route.
  const routeIdentity = { ...identity };
  if (["dsh", "codex", "claude"].includes(identity.backend))
    delete routeIdentity.requiredCapabilities;
  const config = await route(clientOptions, execution);
  const fingerprint = digest([
    "native-resume-v1",
    actor,
    revision ?? null,
    client.binary ? resolve(client.binary) : null,
    config,
    JSON.parse(JSON.stringify(routeIdentity)),
  ]);
  return {
    settings: bound,
    nativeResume: { fingerprint, reset: bound.resetNativeSession === true },
  };
}

// Both calls execute under the existing session row lock. Keep guarded IDs out
// of the v0.7.0 native_id column so an older Host cannot resume an unscoped ID.
const match = " WHERE owner_id=? AND session_id=?";
const select = "SELECT * FROM ak_host_v1_native_resume" + match;
export async function reserveNative(q, lease, row, binding) {
  const ids = scope(lease);
  if (!binding) {
    // Entering history reconstruction (or a direct, unscoped store execution)
    // invalidates native memory, even if this new turn is cancelled.
    await q("DELETE FROM ak_host_v1_native_resume" + match, ...ids);
    return row.native_id;
  }
  const { fingerprint, reset } = binding;
  if (typeof reset !== "boolean" || !/^[0-9a-f]{64}$/.test(id(fingerprint))) fail();
  const [last] = await q(select, ...ids);
  const reservation = policy().session_reserve(
    reset,
    row.native_id != null,
    !!last,
    last?.lease_key != null,
    String(last?.through_seq) === String(row.cursor_seq),
    last?.binding_hash === fingerprint,
  );
  if (reservation !== 1 && reservation !== 2) fail("CONFLICT");
  const previous = reservation === 2 ? last.native_id : null;
  await q(
    `INSERT INTO ak_host_v1_native_resume
       (owner_id,session_id,binding_hash,native_id,lease_key,through_seq)
     VALUES(?,?,?,?,?,?)
     ON CONFLICT(owner_id,session_id) DO UPDATE SET
       binding_hash=excluded.binding_hash, native_id=excluded.native_id,
       lease_key=excluded.lease_key, through_seq=excluded.through_seq`,
    ...ids,
    fingerprint,
    previous,
    key(lease),
    row.cursor_seq,
  );
  if (row.native_id != null)
    await q("UPDATE ak_host_v1_sessions SET native_id=NULL" + match, ...ids);
  return previous;
}

export async function settleNative(q, lease, status, candidate, through, confirmed) {
  const ids = scope(lease);
  const [last] = await q(select, ...ids);
  if (!last) return candidate; // Legacy direct-store contract.
  const token = key(lease);
  // If a worker disappeared, cleanup was not verified or an effect remains
  // ambiguous, leave the lease marker in place. Reuse requires an explicit reset.
  const [unknown] = await q(
    "SELECT 1 FROM ak_host_v1_tools WHERE lease_key=? AND status='unknown' LIMIT 1",
    token,
  );
  const action = policy().session_settle(
    last.lease_key === token,
    confirmed === true,
    !!unknown,
    status === "succeeded",
    last.native_id != null,
    candidate != null,
    last.native_id === candidate,
  );
  switch (action) {
    case 0: // Hold
      break;
    case 1: // Clear
      await q("DELETE FROM ak_host_v1_native_resume" + match, ...ids);
      break;
    case 2: // KeepPrior
    case 3: // BindCandidate
      await q(
        "UPDATE ak_host_v1_native_resume SET native_id=?, through_seq=?, lease_key=NULL" + match,
        action === 2 ? last.native_id : candidate,
        through,
        ...ids,
      );
      break;
    default:
      fail("CONFLICT");
  }
  return null;
}

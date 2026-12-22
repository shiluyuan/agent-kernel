// Only the authenticated host selects a native route. Do not put credentials,
// environment values or expanded instructions in a lease, event or receipt.
import { readFile, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { digest, fail, id, key, scope } from "./store-values.mjs";

// The worker reads program.env from its configuration file. Only the keys
// explicitly inherited by the selected program and credential are additional
// inputs. A client implementation without a config file supplies its own
// service/account generation via resumeRevision.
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
    // DSH steering grants are per execution. They do not identify the engine
    // account, and retaining their values would block every subsequent turn.
    if (spec.backend === "dsh") {
      for (const name of ["AGENT_KERNEL_DSH_STEER_PORT", "AGENT_KERNEL_DSH_STEER_TOKEN"]) {
        names.delete(name);
        if (program.env) delete program.env[name];
      }
    }
    const inherited = [...names].sort().map((name) => [name, client.env[name] ?? null]);
    const workspace = await realpath(config.workspaces[spec.workspaceRef]);
    const policy = config.policies[spec.policyRef];
    if (!policy) fail();
    // Other engines, workspaces, policies and global timeouts can change
    // independently without invalidating this session's verified route.
    return digest([workspace, selected, policy, inherited]);
  } catch {
    // JSON parser errors can contain raw config fragments.
    fail("DENIED");
  }
}

export async function bindRuntime(settings, sessionId, trusted) {
  if (settings.execution.nativeSessionId !== undefined) fail("CONFLICT");
  if (
    (settings.resume !== undefined && typeof settings.resume !== "boolean") ||
    (settings.resetNativeSession !== undefined &&
      (typeof settings.resetNativeSession !== "boolean" ||
        (settings.resetNativeSession && !settings.resume)))
  )
    fail();
  const client = settings.clientOptions ?? {};
  if (!settings.resume && !client.runtimePool) return { settings };

  const execution = structuredClone(settings.execution);
  const clientOptions = { ...client };
  if (client.config || client.env || client.runtimePool)
    clientOptions.env = { ...(client.env ?? process.env) };
  const actor = trusted?.actorId ?? null;
  const revisions = [settings.resumeRevision, trusted?.submission.receipt.configRevision].map(
    (v) => (v === undefined ? null : id(v)),
  );
  const revision = revisions.some((v) => v !== null) ? digest(revisions) : undefined;
  const { attachments: _, history, ...identity } = execution;
  if (client.runtimePool) {
    clientOptions.runtimeSpec = { ...identity, sessionId };
    clientOptions.runtimeActorId = actor ?? undefined;
    clientOptions.runtimeRevision = revision;
  }
  const bound = { ...settings, clientOptions, execution };
  if (!settings.resume) return { settings: bound };
  if (history !== undefined) fail("CONFLICT");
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
  if (
    !reset &&
    (row.native_id != null ||
      (last &&
        (last.lease_key !== null ||
          Number(last.through_seq) !== Number(row.cursor_seq) ||
          last.binding_hash !== fingerprint)))
  )
    fail("CONFLICT");
  const previous = reset ? null : (last?.native_id ?? null);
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
  if (!confirmed || last.lease_key !== token) return null;
  const [unknown] = await q(
    "SELECT 1 FROM ak_host_v1_tools WHERE lease_key=? AND status='unknown' LIMIT 1",
    token,
  );
  if (unknown) return null;
  const native = status === "succeeded" ? candidate : last.native_id;
  if (last.native_id && native !== last.native_id) return null;
  if (native) {
    await q(
      "UPDATE ak_host_v1_native_resume SET native_id=?, through_seq=?, lease_key=NULL" + match,
      native,
      through,
      ...ids,
    );
  } else {
    // A failed first run must never become the next turn's starting point.
    await q("DELETE FROM ak_host_v1_native_resume" + match, ...ids);
  }
  return null;
}

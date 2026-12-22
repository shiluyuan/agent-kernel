import {
  extensionCapabilities,
  requireCapabilities,
  resolveCapabilities,
} from "./capabilities.mjs";
import { digest, fail, id } from "./store-values.mjs";
import { allowed } from "./workspace-validation.mjs";

export function managedRegistry(extensions, guard, permit) {
  async function snapshot(s) {
    if (!extensions) fail("UNSUPPORTED");
    await guard(s, "listCapabilities", { sessionId: s.sessionId });
    const binding = await extensions({ ...s });
    if (!binding) fail("DENIED");
    const { client, query, botId, mode = "chat", policyVersion } = binding;
    const { workspaceRef, policyRef, backend, botRef, agentRef } = query;
    const source = {
      workspaceRef: id(workspaceRef),
      policyRef: id(policyRef),
      backend: id(backend),
      ...(botRef ? { botRef: id(botRef) } : {}),
      ...(agentRef ? { agentRef: id(agentRef) } : {}),
    };
    const catalog = await client.listExtensions(source);
    const items = [],
      enableable = new Set();
    for (const item of catalog.items) {
      if (
        item.kind === "prompt" ||
        !(await permit(s, "inspectCapability", { kind: item.kind, id: item.id }))
      )
        continue;
      items.push(item);
      // The Rust catalog evaluates the policy and engine route before "disabled".
      if (item.available || item.reason === "disabled") enableable.add(item.id);
    }
    const report = resolveCapabilities({
      scope: { botId: id(botId), mode, conversationId: s.sessionId },
      version: digest([s.ownerId, s.actorId, source, id(policyVersion), catalog.revision]),
      items: extensionCapabilities({ ...catalog, items }),
    });
    return { report, source, client, enableable, revision: catalog.revision };
  }
  return {
    async listCapabilities(s) {
      return (await snapshot(s)).report;
    },
    async setCapability(s, p) {
      if (
        typeof p.enabled !== "boolean" ||
        (p.stopActive !== undefined && typeof p.stopActive !== "boolean") ||
        (p.enabled && p.stopActive)
      )
        fail();
      id(p.id);
      if (!["tool", "mcp", "skill"].includes(p.kind)) fail();
      const { report, source, client, enableable, revision } = await snapshot(s);
      if (report.revision !== id(p.revision)) fail("CONFLICT");
      const item = report.items.find((i) => i.kind === p.kind && i.id === p.id);
      if (!item) fail("NOT_FOUND");
      if (
        p.enabled &&
        (!enableable.has(item.id) || item.issues.some((x) => x.code !== "EXTENSION_DISABLED"))
      )
        fail("CONFLICT");
      await guard(s, "setCapability", p);
      if (p.stopActive) await guard(s, "stopActive", p);
      const next = await client.applyExtension(
        { policyRef: source.policyRef, workspaceRef: source.workspaceRef },
        revision,
        {
          op: "setEnabled",
          id: item.id,
          enabled: p.enabled,
          ...(p.stopActive ? { stopActive: true } : {}),
        },
      );
      return {
        id: item.id,
        kind: item.kind,
        enabled: p.enabled,
        extensionRevision: next.revision,
      };
    },
    async bindCapabilities(s, { revision, selected }) {
      if (!Array.isArray(selected) || selected.length > 256) fail();
      const refs = structuredClone(selected);
      for (const ref of refs) allowed(ref, ["id", "kind"]);
      const current = await snapshot(s);
      const report = current.report;
      requireCapabilities(report, { scope: report.scope, revision, selected: refs });
      const byId = new Map(refs.map((ref) => [ref.id, ref.kind]));
      for (const item of report.items) {
        if (byId.get(item.id) !== item.kind) continue;
        if (item.requires.some((ref) => byId.get(ref.id) !== ref.kind)) fail("CONFLICT");
        await guard(s, "useCapability", { id: item.id, kind: item.kind });
      }
      // Pass the actual Rust extension revision to start() for the final CAS.
      return {
        ...current.source,
        extensions: refs.map((x) => x.id),
        extensionRevision: current.revision,
      };
    },
  };
}

// Pass a connected client and server-authorized identity. Catalog checks do
// not start the DSH process or invoke a tool. Worker admission remains final.
import { previewAgentBundle, resolveAgentBundle } from "../bindings/node/index.mjs";

export const reviewBundle = {
  kind: "agent-kernel.agent-bundle",
  schemaVersion: "agent.bundle/v1",
  id: "document-reviewer",
  version: "1.0.0",
  displayName: "Document reviewer",
  profile: {
    backend: "dsh",
    workspaceRef: "project",
    policyRef: "review",
    requiredCapabilities: ["stream", "callback-tools"],
  },
  capabilities: {
    tools: [{ name: "lookup", transport: "callback" }],
    skills: [],
    extensions: [],
  },
};

export async function assembleReview(client, identity, bundle = reviewBundle) {
  const { backend, workspaceRef, policyRef } = bundle.profile;
  const catalog = await client.catalog(policyRef, workspaceRef);
  const engine = catalog.backends.find((entry) => entry.backend === backend && entry.available);
  const capabilities = engine?.capabilities ?? [];
  const preview = previewAgentBundle(bundle, {
    availableBackends: engine ? [backend] : [],
    availableCapabilities: capabilities,
    availableTools: catalog.tools.filter((tool) =>
      capabilities.includes(tool.requiredCapability) &&
      bundle.capabilities.tools.some((selection) =>
        selection.name === tool.name && selection.transport === tool.transport
      )
    ).map((tool) => tool.name),
    availableSkills: capabilities.includes("skills")
      ? catalog.skills.map((skill) => skill.name)
      : [],
  });
  if (!preview.valid) throw Error(preview.errors.join(", "));
  return resolveAgentBundle(bundle, identity);
}

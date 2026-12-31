// Use a client connected to the target deployment before acquiring a pool
// route. Only the host supplies the identity and the per-turn request.
import { createRuntimeProfile, resolveAgentBundle } from "../bindings/node/dist/index.mjs";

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

// The original three-argument example checks a sample turn. Pass the actual
// turn when its input, attachments, template parameters or history matter.
export async function assembleReview(
  client,
  identity,
  bundle = reviewBundle,
  turn = { executionId: "preview", epoch: "1", runId: "preview", input: "Review changes." },
) {
  const assembly = resolveAgentBundle(bundle, identity);
  const { ownerId, actorId, revision, runtimeSpec } = assembly.profile;
  const preview = await client.preview({ ...turn, ...runtimeSpec });
  if (!preview.valid) throw Error(preview.reason);
  if (preview.extensionRevision === null) return assembly;

  // Pin the checked revision before opening the execution route. A later
  // registry change will be rejected by run.start instead of going unnoticed.
  const profile = createRuntimeProfile({
    ownerId, actorId, revision, ...runtimeSpec,
    extensionRevision: preview.extensionRevision,
  });
  return Object.freeze({ ...assembly, profile });
}

import assert from "node:assert/strict";
import test from "node:test";
import { createCapabilityRegistry } from "../bindings/node/index.mjs";

function client() {
  return {
    async catalog() {
      return {
        catalogVersion: 1,
        backends: [{
          backend: "dsh",
          available: true,
          capabilities: ["stream", "callback-tools", "skills"],
          negotiatedAtStart: false,
        }],
        tools: [{
          name: "read_volume",
          description: "Read volume",
          inputSchema: { type: "object" },
          transport: "callback",
          requiredCapability: "callback-tools",
        }],
        mcpServers: [],
        skills: [{ name: "mri-review", requiredCapability: "skills" }],
      };
    },
    async listExtensions() {
      return {
        revision: 4,
        items: [{
          id: "review",
          kind: "skill",
          description: "Review",
          enabled: true,
          available: true,
          tools: [],
          requiredTools: [],
        }],
      };
    },
  };
}

test("capability registry builds inventory without launching a runtime", async () => {
  const registry = createCapabilityRegistry(client());
  const inventory = await registry.inventory({
    policyRef: "p",
    workspaceRef: "w",
    backend: "dsh",
  });
  assert.equal(inventory.extensionRevision, 4);
  assert.equal(inventory.tools[0].name, "read_volume");
  assert.equal(inventory.extensions[0].id, "review");
  assert.equal(Object.isFrozen(inventory), true);
});

test("capability registry reports incompatibilities before start", async () => {
  const check = await createCapabilityRegistry(client()).check({
    policyRef: "p",
    workspaceRef: "w",
    backend: "dsh",
    requiredCapabilities: ["mcp"],
    tools: ["missing_tool"],
    skills: ["missing_skill"],
    extensions: ["missing_extension"],
  });
  assert.equal(check.ok, false);
  assert.deepEqual(check.errors, [
    "capability_unavailable:mcp",
    "tool_unknown:missing_tool",
    "skill_unknown:missing_skill",
    "extension_unknown:missing_extension",
  ]);
});

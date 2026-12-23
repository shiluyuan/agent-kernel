import assert from "node:assert/strict";
import test from "node:test";
import {
  createMcpCapabilitySnapshot,
  hashMcpCapabilitySnapshot,
  validateMcpCapabilitySnapshot,
} from "../bindings/node/index.mjs";

const server = { id: "mri", name: "MRI Data", transport: "http", version: "2026-01" };
const tool = {
  name: "mri.read_slice",
  description: "Read an authorized MRI slice",
  serverId: "mri",
  inputSchema: { type: "object", properties: { index: { type: "integer" } } },
  requiredCapability: "mcp",
};

test("MCP snapshots are immutable and deterministic", () => {
  const first = createMcpCapabilitySnapshot({
    policyRef: "policy:editor",
    workspaceRef: "workspace:case-42",
    revision: 3,
    servers: [server],
    tools: [tool],
    permissions: { allowedCapabilities: ["mcp"], deniedCapabilities: [] },
  });
  const second = createMcpCapabilitySnapshot({
    policyRef: "policy:editor",
    workspaceRef: "workspace:case-42",
    revision: 3,
    servers: [{ ...server }],
    tools: [{ ...tool }],
    permissions: { allowedCapabilities: ["mcp"], deniedCapabilities: [] },
  });
  assert.equal(first.hash, second.hash);
  assert.equal(hashMcpCapabilitySnapshot(first), first.hash);
  assert.equal(validateMcpCapabilitySnapshot(first).hash, first.hash);
  assert(Object.isFrozen(first));
  assert(Object.isFrozen(first.servers[0]));
  assert.equal(first.invokeTool, undefined);
});

test("server and tool order is canonicalized", () => {
  const one = createMcpCapabilitySnapshot({
    policyRef: "p",
    workspaceRef: "w",
    servers: [
      { id: "z", name: "Z", transport: "callback" },
      { id: "a", name: "A", transport: "stdio" },
    ],
    tools: [
      { name: "z.tool", description: "z", serverId: "z" },
      { name: "a.tool", description: "a", serverId: "a" },
    ],
  });
  assert.deepEqual(one.servers.map((entry) => entry.id), ["a", "z"]);
  assert.deepEqual(one.tools.map((entry) => entry.name), ["a.tool", "z.tool"]);
});

test("snapshots reject private transport details and executable fields", () => {
  assert.throws(
    () => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w",
      servers: [{ id: "mri", name: "MRI", transport: "http", url: "https://private" }],
    }),
    /Unknown MCP server field url/,
  );
  assert.throws(
    () => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w",
      servers: [{ id: "mri", name: "MRI", transport: "http" }],
      tools: [{ name: "mri.run", description: "run", serverId: "mri", inputSchema: { command: "rm" } }],
    }),
    /restricted/,
  );
  assert.throws(
    () => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w",
      servers: [{ id: "mri", name: "MRI", transport: "http" }],
      tools: [{ name: "mri.run", description: "https://private", serverId: "mri" }],
    }),
    /Invalid MCP snapshot tool description/,
  );
});

test("snapshots reject unknown servers, conflicts and tampered hashes", () => {
  assert.throws(
    () => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w",
      servers: [{ id: "mri", name: "MRI", transport: "http" }],
      tools: [{ name: "x", description: "x", serverId: "missing" }],
    }),
    /Unknown MCP tool server/,
  );
  assert.throws(
    () => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w",
      permissions: { allowedCapabilities: ["mcp"], deniedCapabilities: ["mcp"] },
    }),
    /allow and deny/,
  );
  const snapshot = createMcpCapabilitySnapshot({ policyRef: "p", workspaceRef: "w" });
  assert.throws(
    () => validateMcpCapabilitySnapshot({ ...snapshot, revision: 2 }),
    /hash_mismatch/,
  );
  assert.throws(
    () => validateMcpCapabilitySnapshot({ ...snapshot, endpoint: "private" }),
    /Unknown MCP snapshot field endpoint/,
  );
});

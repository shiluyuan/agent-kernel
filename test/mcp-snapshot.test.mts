import assert from "node:assert/strict";
import test from "node:test";
import {
  createMcpCapabilitySnapshot,
  hashMcpCapabilitySnapshot,
  validateMcpCapabilitySnapshot,
} from "../bindings/node/dist/index.mjs";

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
  // Pinned against the v1 snapshot before Rust normalization.
  assert.equal(first.hash, "67942e9c1e5b253d9a5776a404f668dbac611ef6fa48a7001047daf5d33757a6");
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

test("MCP inventory rejects non-JSON schemas, ambiguous fields and path-like identifiers", () => {
  const spec = { policyRef: "p", workspaceRef: "w", servers: [server] };
  for (const inputSchema of [
    { value: new Date() }, { values: Array(1) },
    JSON.parse('{"__proto__":{"hidden":true}}'),
    Array.from({ length: 66 }).reduce(value => ({ value }), null),
  ]) assert.throws(() => createMcpCapabilitySnapshot({ ...spec, tools: [{ ...tool, inputSchema }] }));
  for (const ref of ["C:\\private", "..\\local", "D:/lab", "~/.config"]) {
    assert.throws(() => createMcpCapabilitySnapshot({ ...spec, policyRef: ref }));
  }
  for (const field of ["servers", "tools"]) {
    assert.throws(() => createMcpCapabilitySnapshot({ ...spec, [field]: Array(1) }));
  }
});

test("MCP tool names can describe token counting without containing a key", () => {
  const inventory = createMcpCapabilitySnapshot({
    policyRef: "p", workspaceRef: "w", servers: [server], tools: [{ ...tool, name: "count_tokens" }],
  });
  assert.equal(inventory.tools[0].name, "count_tokens");
});

test("nested MCP schemas cannot mutate a previously hashed snapshot", () => {
  const snapshot = createMcpCapabilitySnapshot({
    policyRef: "p", workspaceRef: "w", servers: [server], tools: [tool],
    permissions: { deniedCapabilities: ["callback-tools"] },
  });
  assert.throws(() => { snapshot.tools[0].inputSchema.properties.index.type = "string"; }, TypeError);
  assert.throws(() => snapshot.permissions.deniedCapabilities.pop(), TypeError);
  assert.equal(validateMcpCapabilitySnapshot(snapshot).hash, snapshot.hash);
});

test("MCP assembly receives only local identifiers, known enums and schema indexes", (t) => {
  const encode = TextEncoder.prototype.encode;
  const captured = [];
  t.mock.method(TextEncoder.prototype, "encode", function (value) {
    if (typeof value === "string" && value.startsWith('["assembly","mcp",'))
      captured.push(JSON.parse(value)[2].input);
    return encode.call(this, value);
  });
  const inventory = createMcpCapabilitySnapshot({
    policyRef: "local-policy", workspaceRef: "local-workspace",
    servers: [{ id: "local-service", name: "local-name", transport: " HTTP " }],
    tools: ["z", "a"].map(letter => ({
      name: "local-" + letter, description: "local-description", serverId: "local-service",
      inputSchema: { type: "object", properties: { ["local-" + letter]: { type: "integer" } } },
    })),
    permissions: { allowedCapabilities: ["mcp", "mcp"] },
  });
  assert.equal(captured.length, 1);
  assert.doesNotMatch(JSON.stringify(captured), /local-|properties|integer/);
  const [request] = captured;
  assert.equal(request.servers[0].transport, "http");
  assert.deepEqual(request.servers[0].id, request.tools[1].serverId);
  assert.deepEqual(request.tools.map(tool => tool.inputSchema), [0, 1]);
  assert.deepEqual(inventory.permissions.allowedCapabilities, ["mcp"]);
  assert.deepEqual(inventory.tools.map(tool => Object.keys(tool.inputSchema.properties)), [
    ["local-a"], ["local-z"],
  ]);
});

test("MCP assembly checks normalized identities and bounded permission lists", () => {
  const spec = { policyRef: "p", workspaceRef: "w", servers: [server] };
  for (const [override, message] of [
    [{ servers: [server, { ...server, id: " mri " }] }, "Duplicate MCP snapshot server"],
    [{ tools: [tool, { ...tool, name: " mri.read_slice " }] }, "Duplicate MCP snapshot tool"],
    [{ tools: [{ ...tool, serverId: "other" }] }, "Unknown MCP tool server other"],
    [{ tools: [{ ...tool, requiredCapability: "unknown" }] }, "Unsupported MCP tool capability"],
    [{ permissions: { allowedCapabilities: ["unknown"] } }, "Unsupported MCP permission unknown"],
    [{ permissions: { hidden: [] } }, "Unknown MCP permission field hidden"],
    [{ permissions: { deniedCapabilities: Array(3).fill("mcp") } }, "Invalid MCP permission deniedCapabilities"],
    [{ tools: Array(257) }, "Invalid MCP snapshot tools"],
    [{ servers: Array(65) }, "Invalid MCP snapshot servers"],
  ]) assert.throws(() => createMcpCapabilitySnapshot({ ...spec, ...override }), { name: "TypeError", message });
  let reads = 0;
  const candidate = { ...tool, get inputSchema() { reads++; return {}; } };
  assert.throws(() => createMcpCapabilitySnapshot({ ...spec, tools: [candidate] }), TypeError);
  assert.equal(reads, 0);
});

test("MCP tool schemas reject nested accessors without invoking them", () => {
  let reads = 0;
  const read = () => {
    reads++;
    return "string";
  };
  const field = Object.defineProperty({}, "type", { get: read, enumerable: true });
  const values = Object.defineProperty([], "0", { get: read, enumerable: true });
  for (const inputSchema of [{ properties: { field } }, { enum: values }]) {
    assert.throws(() => createMcpCapabilitySnapshot({
      policyRef: "p", workspaceRef: "w", servers: [server], tools: [{ ...tool, inputSchema }],
    }), TypeError);
  }
  assert.equal(reads, 0);
});

test("a custom iterator cannot fill a hole in a nested MCP schema array", () => {
  let reads = 0;
  const values = Array(1);
  values[Symbol.iterator] = function* () {
    reads++;
    yield "injected";
  };
  assert.throws(() => createMcpCapabilitySnapshot({
    policyRef: "p", workspaceRef: "w", servers: [server],
    tools: [{ ...tool, inputSchema: { enum: values } }],
  }), TypeError);
  assert.equal(reads, 0);
});

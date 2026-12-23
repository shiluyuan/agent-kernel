# MCP Capability Snapshot

`createMcpCapabilitySnapshot` creates the browser-safe declaration of the MCP surface for one policy, workspace, and revision. It contains logical server IDs, transport labels, tool schemas, and explicit capability permissions.

```js
import { createMcpCapabilitySnapshot } from "@shiluyuan/agent-kernel-client";

const snapshot = createMcpCapabilitySnapshot({
  policyRef: "policy:editor",
  workspaceRef: "workspace:case-42",
  revision: 3,
  servers: [{ id: "mri", name: "MRI Data", transport: "http", version: "2026-01" }],
  tools: [{
    name: "mri.read_slice",
    description: "Read an authorized MRI slice",
    serverId: "mri",
    inputSchema: { type: "object", properties: { index: { type: "integer" } } },
    requiredCapability: "mcp",
  }],
  permissions: { allowedCapabilities: ["mcp"], deniedCapabilities: [] },
});
```

The returned value is deeply frozen and has a deterministic SHA-256 hash. Servers and tools are sorted by logical ID, and the same declaration produces the same hash regardless of input order. `validateMcpCapabilitySnapshot` verifies the version, shape, and hash before a product stores or forwards it.

The snapshot deliberately excludes URLs, headers, process commands, environment variables, credentials, and executable callbacks. A trusted product adapter resolves the logical server ID to its private MCP configuration after authorization. The snapshot itself exposes no method that can start a process or invoke a tool.

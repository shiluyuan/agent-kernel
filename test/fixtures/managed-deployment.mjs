// Isolated demo grants for the deterministic bridge-v1 peer.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function tool(description, properties) {
  return {
    description,
    inputSchema: {
      type: "object",
      properties,
      required: Object.keys(properties).filter((key) => key !== "scenario"),
      additionalProperties: false,
    },
  };
}

export async function deployment(root) {
  const workspace = join(root, "workspace");
  const config = join(root, "worker.json");
  const trace = join(root, "bridge.jsonl");
  const path = join(root, "deployment.json");
  await mkdir(workspace);
  await writeFile(trace, "");
  const bridge = fileURLToPath(new URL("./managed-gewu.mjs", import.meta.url));
  const capabilities = ["stream", "mcp", "callback-tools", "system-prompt"];
  const backend = "bridge-v1";
  const string = { type: "string" };
  const fields = {
    metric: string, scope: string,
    scenario: { enum: ["compare", "random", "zero", "missing", "mismatch", "invalid"] },
  };
  const policy = {
    backends: [backend], workspaces: ["demo"], bridgeAgents: ["fixture"], capabilities,
    toolDescriptors: {
      query_metrics: { sideEffects: ["read"] },
      lookup_definition: { sideEffects: ["read"] },
    },
    tools: {
      query_metrics: tool("Read synthetic aggregates", fields),
      lookup_definition: tool("Read a mediated synthetic definition", fields),
      delegate: tool("Delegate a task", { role: string, input: string, tokens: { type: "integer" } }),
      wait: tool("Wait for child receipts", { handles: { type: "array", items: { type: "object" } } }),
    },
  };
  const worker = {
    workspaces: { demo: workspace },
    policies: { readonly: policy },
    backends: {},
    bridgeAgents: {
      fixture: { program: { command: process.execPath, args: [bridge, trace] }, capabilities },
    },
    timeoutSeconds: 20,
  };
  const settings = {
    id: "analytics-readonly", owner: "fixture-owner", config, backend,
    identityDomain: "demo", workspaceRef: "demo", policyRef: "readonly",
    revision: "test-1", agentRef: "fixture",
    tools: ["query_metrics", "lookup_definition"],
    hooks: ["confirm_scope"],
    skills: ["attribution"],
    mcpTools: { lookup_definition: "metrics-catalog" },
    grants: {
      ...Object.fromEntries(capabilities.map((name) => [name, "native"])),
      "instructions-skill": "instructions-only",
      "controlled-delegation": "managed",
    },
  };
  await writeFile(config, JSON.stringify(worker));
  await writeFile(path, JSON.stringify(settings));
  return { path, trace, settings };
}

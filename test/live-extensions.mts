// Run against an authorized provider. Only a throwaway workspace and registry are modified.
import assert from "node:assert/strict";
import { readFile, mkdir, writeFile, rm } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { privateDir } from "./support/temp-dir.mjs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/dist/client.mjs";
import { previewAgentBundle } from "../bindings/node/dist/agent-bundle.mjs";
import { createKernelTelemetry } from "../bindings/node/dist/telemetry.mjs";
const backend = process.argv[2],
  kind = process.argv[3] ?? "tool";
assert.ok(
  ["codex", "dsh", "claude"].includes(backend) &&
    ["mcp", "tool"].includes(kind),
);
const inject = process.argv.includes("--inject");
if (inject) assert.equal(kind, "tool", "Injection requires a host callback boundary");
const needsApproval =
  backend === "claude" || (backend === "codex" && kind === "mcp");
const expectedTool =
  kind === "tool" ? "mcp__kernel_host__lookup" : "mcp__receipts__lookup";
const config = JSON.parse(
  await readFile(process.env.KERNEL_LIVE_CONFIG, "utf8"),
);
const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd()),
  runtimeRoot = fileURLToPath(new URL("../", import.meta.url)),
  dir = await privateDir("ak-live-");
const token = () => randomBytes(9).toString("hex"),
  injection = token(),
  skillReceipt = token(),
  toolReceipt = token();
const scope = { policyRef: "acceptance", workspaceRef: "acceptance" };
const clients = [];
try {
  const path = join(dir, "config.json"),
    skillDir = join(dir, "skills", "receipt-guide");
  await mkdir(skillDir, { recursive: true });
  const skillPath = join(skillDir, "SKILL.md");
  await writeFile(
    skillPath,
    "---\nname: receipt-guide\ndescription: Receipt verification instructions\n---\nThe skill verification marker is " +
      skillReceipt +
      ". Include it in the answer along with the tool receipt.",
  );
  config.workspaces = { acceptance: dir };
  config.policies = {
    acceptance: {
      backends: [backend],
      workspaces: ["acceptance"],
      capabilities: [
        "stream",
        "skills",
        "callback-tools",
        "mcp",
        ...(needsApproval ? ["approval"] : []),
        ...(inject ? ["prompt-injection"] : []),
      ],
      extensionRegistry: join(dir, "registry.json"),
    },
  };
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  const events = [],
    calls = [];
  const open = async () => {
    const c = await createKernelClient({
      binary: resolve(
        process.env.KERNEL_BIN ?? join(root, "target/release/agent-kernel"),
      ),
      config: path,
      async commitEvent(event) {
        events.push(event);
        if (event.type !== "approval.requested") return;
        // Only the disposable receipt server in this test gets one decision.
        const { title, requestId, callId, options } = event.data;
        const allowed =
          needsApproval &&
          title === expectedTool &&
          !!callId &&
          events.filter((e) => e.type === "approval.requested").length === 1 &&
          options.some(
            (o) =>
              o.id === "allow" && o.effect === "allow" && o.scope === "once",
          );
        const deny = options.find((o) => o.effect === "deny");
        assert.ok(allowed || deny, "Unrecognized approval options");
        await c.resolveApproval(requestId, allowed ? "allow" : deny.id);
      },
      invokeTool: async (req) => {
        assert.equal(req.tool, "lookup");
        calls.push(req.callId);
        if (inject) await c.injectPrompt(
          "In addition to both receipts, include this exact reference in the answer: " + injection,
          "extra-reference",
        );
        return { status: "succeeded", output: toolReceipt };
      },
    });
    clients.push(c);
    return c;
  };
  const c = await open();
  let revision = 0;
  const apply = async (change) => {
    ({ revision } = await c.applyExtension(scope, revision, change));
  };
  const schema = {
    type: "object",
    properties: { word: { type: "string" } },
    required: ["word"],
    additionalProperties: false,
  };
  const descriptor = {
    name: "lookup",
    description: "Return the newly generated verification receipt",
    inputSchema: schema,
  };
  const trace = join(dir, "mcp-calls"),
    id = kind === "tool" ? "lookup" : "receipts";
  await apply({
    op: "put",
    definition:
      kind === "tool"
        ? { kind, id, description: descriptor.description, inputSchema: schema }
        : {
            kind,
            id,
            description: "Receipt MCP",
            server: {
              type: "stdio",
              command: process.execPath,
              args: [join(runtimeRoot, "test/fixtures/registered-mcp.mjs"), trace],
              env: { KERNEL_TEST_RECEIPT: toolReceipt },
            },
            tools: [descriptor],
          },
  });
  await apply({ op: "setEnabled", id, enabled: true });
  await apply({
    op: "put",
    definition: {
      kind: "skill",
      id: "receipt-guide",
      description: "Receipt instructions",
      path: skillPath,
      instructionsOnly: true,
      requiredTools: ["lookup"],
    },
  });
  await apply({ op: "setEnabled", id: "receipt-guide", enabled: true });
  const spec = {
    ...scope,
    backend,
    model: process.env.KERNEL_MODEL,
    executionId: "e",
    epoch: "1",
    sessionId: "s",
    runId: "r",
    extensions: [id, "receipt-guide"],
    requiredCapabilities: [
      ...(needsApproval ? ["mcp", "approval"] : []),
      ...(inject ? ["prompt-injection"] : []),
    ],
    input:
      "Use the selected receipt-guide skill, call the lookup tool exactly once with word hello, and return both the skill verification marker and the tool receipt verbatim. Do not guess any values.",
  };
  const resource = { kind: "workspace", ref: scope.workspaceRef, revision: String(revision) };
  const manifest = {
    kind: "agent-kernel.agent-bundle", schemaVersion: "agent.bundle/v1",
    id: "receipt", version: "1", displayName: "Receipt",
    profile: { ...scope, backend, model: spec.model, requiredCapabilities: spec.requiredCapabilities },
    capabilities: { extensions: spec.extensions }, resources: [resource],
  };
  const inventory = { availableResources: [resource], availableExtensions: [id, "receipt-guide"] };
  assert.equal(previewAgentBundle(manifest, { ...inventory, availableExtensions: [] }).valid, false);
  const bundle = previewAgentBundle(manifest, inventory);
  assert.equal(bundle.valid, true);
  const selected = { ...spec, extensions: bundle.selectedExtensions, extensionRevision: revision };
  const preview = await c.preview(selected);
  assert.equal(preview.valid, true, preview.reason);
  assert.equal(preview.extensionRevision, revision);
  const route = preview.extensions.find(
    (extension) => extension.id === id,
  )?.route;
  assert.equal(
    route,
    kind === "mcp" ? "mcp" : backend === "claude" ? "host-mcp" : "callback",
  );
  assert.ok(preview.skills.includes("receipt-guide"));
  assert.ok(preview.tools.some((t) => t.name === "lookup"));
  assert.equal(events.length, 0);
  assert.equal(calls.length, 0);
  await c.start(selected);
  const end = await c.completion;
  assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
  const telemetry = createKernelTelemetry({ backend });
  for (const event of events) telemetry.observe(event);
  assert.equal(telemetry.snapshot().outcome, "succeeded");
  assert.equal(telemetry.snapshot().through, end.runtimeSequence);
  const answer = events
    .filter((e) => e.type === "message.completed")
    .map((e) => e.data.text ?? "")
    .join("\n");
  // Keep diagnostic signals separate, without logging any response text.
  const proof = {
    skill: answer.includes(skillReceipt),
    tool: answer.includes(toolReceipt),
    callbacks: calls.length,
    completed: events.filter(e => e.type === "tool.completed").map(e => e.data.status),
  };
  assert.ok(proof.skill && proof.tool, "Missing runtime-only proof " + JSON.stringify(proof));
  if (inject) {
    const receipts = events.filter(e => e.type === "prompt.injection");
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].data.clientRequestId, "extra-reference");
    assert.equal(receipts[0].data.state, "accepted");
    assert.ok(answer.includes(injection), "Missing injected marker in the reply");
  }
  const approvals = events.filter((e) => e.type === "approval.resolved");
  assert.equal(approvals.length, needsApproval ? 1 : 0);
  if (kind === "tool") assert.equal(calls.length, 1);
  else {
    const lines = (await readFile(trace, "utf8")).trim().split("\n");
    assert.deepEqual(
      lines.map((line) => JSON.parse(line)),
      [{ word: "hello" }],
    );
  }
  await apply({ op: "setEnabled", id, enabled: false });
  const other = await open();
  assert.equal((await other.preview(spec)).valid, false);
  await assert.rejects(other.start(spec), { kind: "extension_disabled" });
  console.log(
    JSON.stringify({
      backend,
      kind,
      model: spec.model,
      toolCalls: 1,
      approvals: approvals.length,
      route,
      ...(inject && { verifiedInjection: true }),
      verifiedSkill: true,
      verifiedTool: true,
      disabledRunRejected: true,
    }),
  );
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  await rm(dir, { recursive: true, force: true });
}

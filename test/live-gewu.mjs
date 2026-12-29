// Paid UX04 acceptance. Only synthetic data are shared between the two models.
// Run against the SDKs installed per docs/managed-install.md.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { privateDir } from "./support/temp-dir.mjs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { liveRuntime, selectRoutes, verified } from "./support/live-route.mjs";

const [provider, reviewProvider] = process.argv.slice(2);
const [main, review] = selectRoutes(provider, reviewProvider);
const installed = resolve(process.env.KERNEL_MANAGED_DIR);
const root = await privateDir("ak-gewu-");
const report = { phase: "setup", dsh: [], codex: [] };
const running = [];
const tools = ["query_metrics", "lookup_definition"];
const caps = ["stream", "system-prompt", "callback-tools", "mcp"];
const native = Object.fromEntries(caps.map((c) => [c, "native"]));
const string = { type: "string" };
const schema = (properties) => ({
  type: "object",
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const tool = (description, properties) => ({
  description,
  inputSchema: schema(properties),
});
const metric = {
  metric: { type: "string", enum: ["revenue"] },
  scope: { type: "string", enum: ["aggregate"] },
};
const catalog = {
  query_metrics: tool(
    "Analyst only. Call once to read both complete months of aggregate revenue. Include the returned ref.",
    metric,
  ),
  lookup_definition: tool(
    "Reviewer only. Call once for both periods. Returns the aggregation, denominator, time windows, units and lag. Include the returned ref.",
    metric,
  ),
  delegate: tool(
    "Start one scoped read-only assignment. Delegate numbers to analyst and definitions to reviewer. Do not call their tools directly. Give the task in input and reserve 3000 tokens. Returns a handle {childId,runId}.",
    {
      role: { type: "string", enum: ["analyst", "reviewer"] },
      input: string,
      tokens: { type: "integer", enum: [3000] },
    },
  ),
  wait: tool(
    "Collect the two assignments. Pass both complete handles from delegate. Check the summaries and evidence references.",
    {
      handles: {
        type: "array",
        items: schema({ childId: string, runId: string }),
      },
    },
  ),
};
const worker = {
  workspaces: {},
  policies: {},
  backends: {},
  modelGateways: {},
  modelProfiles: {},
  timeoutSeconds: 100,
};
async function profile(backend, route, id, names) {
  const home = join(root, backend);
  await mkdir(home);
  const runtime = await liveRuntime(
    home,
    backend,
    route,
    report[backend],
    (body, r) => {
      const names = body.tools?.map((t) => t.name) ?? [];
      r.delegate = names.includes("delegate");
      r.metrics = names.includes("query_metrics");
      r.definition = names.includes("lookup_definition");
    },
    backend === "dsh" ? 11 : 3,
  );
  running.push(runtime);
  worker.workspaces[id] = runtime.cwd;
  worker.backends[backend] = runtime.program;
  worker.modelGateways[id] = {
    baseUrl: runtime.origin + "/v1",
    protocol: "openai-responses",
  };
  worker.modelProfiles[id] = { model: route.model, gateway: id };
  worker.policies[id] = {
    backends: [backend],
    workspaces: [id],
    capabilities: caps,
    codexSandbox: "read-only",
    modelProfiles: [id],
    toolDescriptors: Object.fromEntries(
      names
        .filter((t) => tools.includes(t))
        .map((t) => [t, { sideEffects: ["read"] }]),
    ),
    tools: Object.fromEntries(names.map((t) => [t, catalog[t]])),
  };
  return {
    id,
    revision: "1",
    backend,
    workspaceRef: id,
    policyRef: id,
    modelRef: id,
    grants: { ...native },
  };
}

try {
  const dir = join(root, "gewu");
  await cp(join(installed, "examples/apps/gewu"), dir, { recursive: true });
  const yaml = join(dir, "agent.yaml");
  const manifest = await readFile(yaml, "utf8");
  assert.ok(manifest.includes("- id: reviewer"));
  await writeFile(
    yaml,
    manifest.replace(
      "- id: reviewer",
      "- id: reviewer\n      profileRef: review-profile",
    ),
  );
  const primary = await profile(
    "dsh",
    main,
    "analytics-readonly",
    Object.keys(catalog),
  );
  const secondary = await profile("codex", review, "review-profile", [
    "lookup_definition",
  ]);
  const config = join(root, "config.json");
  await writeFile(config, JSON.stringify(worker), { mode: 0o600 });
  await writeFile(
    join(root, "deployment.json"),
    JSON.stringify({
      ...primary,
      owner: "test",
      identityDomain: "synthetic",
      config,
      tools,
      hooks: ["confirm_scope"],
      skills: ["attribution"],
      mcpTools: { lookup_definition: "metrics-catalog" },
      grants: {
        ...native,
        "instructions-skill": "instructions-only",
        "controlled-delegation": "managed",
      },
      childProfiles: [secondary],
    }),
    { mode: 0o600 },
  );
  report.phase = "python";
  const { stdout } = await promisify(execFile)(
    join(installed, ".venv/bin/python"),
    ["-I", join(import.meta.dirname, "support/live-gewu.py"), root],
    {
      timeout: 210000,
      cwd: root,
      env: {
        HOME: root,
        TMPDIR: tmpdir(),
        PATH: "/usr/bin:/bin",
        AGENT_KERNEL_HOST: join(installed, "bin/agent-kernel-host"),
      },
    },
  );
  report.sdk = JSON.parse(stdout);
  assert.equal(report.sdk.phase, "passed");
  assert.ok(
    verified(report.dsh, main.model) && verified(report.codex, review.model),
  );
  assert.ok(report.dsh.some((r) => r.delegate));
  assert.ok(report.dsh.some((r) => r.metrics && !r.definition && !r.delegate));
  assert.ok(
    report.codex.every((r) => r.definition && !r.delegate && !r.metrics),
  );
  report.phase = "passed";
} catch (error) {
  process.exitCode = 1;
  report.line = error.stack?.match(/live-gewu.mjs:(\d+)/)?.[1];
} finally {
  await Promise.allSettled(running.map((r) => r.close()));
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report));
}

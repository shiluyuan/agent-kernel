// Paid UX08. The launcher holds the metering proxy, outside the native
// process tree. Neither the Host nor Codex gets a scripting runtime on PATH.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { liveRuntime, selectRoute, verified } from "./support/live-route.mjs";
import { privateDir } from "./support/temp-dir.mjs";

const route = selectRoute(process.argv[2]);
const dir = resolve(process.env.KERNEL_MANAGED_DIR);
const binary = join(dir, "bin/agent-kernel-host");
const { AgentApp } = await import(
  join(dir, "node_modules/@shiluyuan/agent-kernel-client/dist/managed/index.mjs")
);
const root = await privateDir("ak-native-");
const app = join(root, "app"),
  deployment = join(root, "deployment.json"),
  config = join(root, "worker.json");
const env = { HOME: root, PATH: "", TMPDIR: root };
const json = async (cmd, args) =>
  JSON.parse(
    (await promisify(execFile)(cmd, args, { cwd: root, env, timeout: 120000 }))
      .stdout,
  );
const save = (path, v) => writeFile(path, JSON.stringify(v), { mode: 0o600 });
const report = {
  phase: "setup",
  backend: "codex",
  model: route.model,
  requests: [],
};
let runtime;
try {
  const code = () => randomBytes(6).toString("hex");
  const role = code(),
    skill = code();
  runtime = await liveRuntime(
    root,
    "codex",
    route,
    report.requests,
    undefined,
    1,
  );
  runtime.program.env.PATH = "";
  const caps = ["stream", "system-prompt"];
  await mkdir(join(app, "skills", "label"), { recursive: true });
  await save(join(app, "agent.yaml"), {
    apiVersion: "agent.app/v1",
    id: "native",
    version: "1.0.0",
    profileRef: "test",
    requires: caps,
    skills: [{ id: "label", delivery: "instructions-only", requiredTools: [] }],
  });
  await writeFile(
    join(app, "AGENTS.md"),
    "Your public role label is " +
      role +
      ". Include it verbatim in every answer.",
  );
  await writeFile(
    join(app, "skills/label/SKILL.md"),
    "Also include this exact skill label in every answer: " + skill,
  );
  await save(config, {
    workspaces: { project: runtime.cwd },
    backends: { codex: runtime.program },
    timeoutSeconds: 90,
    modelGateways: {
      local: { baseUrl: runtime.origin + "/v1", protocol: "openai-responses" },
    },
    modelProfiles: { selected: { model: route.model, gateway: "local" } },
    policies: {
      read: {
        backends: ["codex"],
        workspaces: ["project"],
        capabilities: caps,
        codexSandbox: "read-only",
      },
    },
  });
  await save(deployment, {
    id: "test",
    owner: "native",
    identityDomain: "synthetic",
    config,
    backend: "codex",
    revision: "1",
    workspaceRef: "project",
    policyRef: "read",
    modelRef: "selected",
    skills: ["label"],
    grants: {
      stream: "native",
      "system-prompt": "native",
      "instructions-skill": "instructions-only",
    },
  });
  report.phase = "check";
  const preview = await json(binary, [
    "check",
    app,
    "--deployment",
    deployment,
  ]);
  const sdk = await AgentApp.load(app, {
    binary,
    deployment,
    db: join(root, "node.db"),
  });
  try {
    assert.deepEqual(await sdk.preview(), preview);
  } finally {
    await sdk.close();
  }
  const python = await json(join(dir, ".venv/bin/python"), [
    "-I",
    "-c",
    `
import sys, json, asyncio
from agent_kernel import AgentApp
async def check():
    async with await AgentApp.load(sys.argv[1],binary=sys.argv[2],deployment=sys.argv[3],db="py.db") as app:
        print(json.dumps(await app.preview()))
asyncio.run(check())
`,
    app,
    binary,
    deployment,
  ]);
  assert.deepEqual(python, preview);
  assert.ok(
    preview.definition.appDigest &&
      preview.profiles.primary.capabilities.canSendBusinessInput,
  );
  assert.equal(report.requests.length, 0);
  report.samePreview = true;
  report.phase = "run";
  const result = await json(binary, [
    "run",
    app,
    "--db",
    join(root, "native.db"),
    "--deployment",
    deployment,
    "--input",
    "Give your role label, skill label and 37 + 42. No tools.",
  ]);
  report.status = result.status;
  report.labels = result.text.includes(role) && result.text.includes(skill);
  report.task = /\b79\b/.test(result.text);
  assert.ok(report.labels && report.task && result.status === "succeeded");
  assert.ok(verified(report.requests, route.model));
  report.phase = "passed";
} catch (error) {
  process.exitCode = 1;
  report.line = error.stack?.match(/live-native-host.mjs:(\d+)/)?.[1];
  report.error = error.name;
} finally {
  await runtime?.close();
  await rm(root, { recursive: true, force: true });
  console.log(JSON.stringify(report));
}

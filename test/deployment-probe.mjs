// Exercise a shipped probe against the real worker and deterministic protocol events.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const dist = resolve(process.argv[2]);
const dir = await mkdtemp(join(tmpdir(), "deployed-kernel-"));
const mount = join(dir, "mount");
const policy = {
  workspaces: ["project"],
  backends: ["codex"],
  capabilities: [],
};
const config = {
  workspaces: { project: mount },
  timeoutSeconds: 15,
  policies: { default: policy },
  backends: {
    codex: {
      command: process.execPath,
      args: [
        fileURLToPath(new URL("./fixtures/codex-probe.mjs", import.meta.url)),
      ],
      env: { PROBE_TEST_SECRET: "must-not-leak" },
    },
  },
};
try {
  await mkdir(mount);
  const cfg = join(dir, "kernel.json");
  async function run() {
    await writeFile(cfg, JSON.stringify(config), { mode: 0o600 });
    const result = spawnSync(
      process.execPath,
      [join(dist, "examples/probe-codex.mjs")],
      {
        env: {
          ...process.env,
          KERNEL_LIVE_CONFIG: cfg,
          KERNEL_MODEL: "fixture",
          KERNEL_BIN: join(dist, "bin/agent-kernel"),
        },
        encoding: "utf8",
        timeout: 60000,
      },
    );
    assert.ok(!result.error);
    assert.ok(!result.stdout.includes("must-not-leak"));
    assert.deepEqual(await readdir(mount), []);
    return [result.status, JSON.parse(result.stdout)];
  }
  const [ok, base] = await run();
  assert.equal(ok, 0);
  assert.equal(base.checks.chat.status, "passed");
  assert.equal(base.checks.hostTool.status, "not_tested");
  assert.equal(base.checks.nativeEdit.status, "not_tested");
  assert.match(base.kernelVersion, /^\d+\.\d+\.\d+/);
  policy.capabilities.push("callback-tools", "file-diffs");
  policy.codexSandbox = "workspace-write";
  policy.tools = {
    lookup: {
      description: "Read probe",
      inputSchema: {
        type: "object",
        properties: { word: { type: "string" } },
        required: ["word"],
      },
    },
  };
  const [partial, verified] = await run();
  assert.equal(partial, 1);
  assert.equal(verified.checks.chat.status, "passed");
  assert.equal(verified.checks.hostTool.status, "passed");
  assert.deepEqual(verified.checks.nativeEdit, {
    status: "failed",
    reason: "worktree_evidence_missing",
  });
  console.log(
    "PASS packaged Codex probe, independent checks, policy skips, verified callback, rejected false native success and clean mount",
  );
} finally {
  await rm(dir, { recursive: true, force: true });
}

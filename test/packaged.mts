// Validate an extracted distribution from a different working directory.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { verifyComponents } from "../scripts/component-versions.mjs";
const root = resolve(process.argv[2]),
  sourceRoot = resolve(
    process.env.KERNEL_SOURCE_ROOT ?? fileURLToPath(new URL("../../..", import.meta.url)),
  ),
  binary = join(root, "bin", "agent-kernel");
const scratch = await mkdtemp(join(tmpdir(), "kernel archive "));
try {
  for (const required of [
    "bindings/node/dist/runtime/runtime-connection.mjs",
    "bindings/node/dist/runtime/runtime-pool.mjs",
    "bindings/node/dist/runtime/runtime-supervisor.mjs",
    "bindings/host/dist/storage/store.mjs",
    "bindings/host/dist/storage/store-sql.mjs",
  ]) {
    await readFile(join(root, required));
  }
  const checker = await import(
    pathToFileURL(join(root, "scripts/component-versions.mjs"))
  );
  const worker = execFileSync(binary, ["--version"], { encoding: "utf8" }).trim();
  assert.deepEqual(
    await checker.verifyComponents(root, worker),
    await verifyComponents(sourceRoot, worker),
  );
  const api = await import(pathToFileURL(join(root, "bindings/node/dist/index.mjs")));
  const sources = [
    { id: "first", kind: "user", text: "Use CSV only.", required: true, whole: true },
  ];
  const snapshot = api.buildTaskContext({ sources, query: "CSV", maxChars: 100 });
  assert.equal(snapshot.sources[0].text, sources[0].text);
  assert.equal(api.restrictTaskContext(snapshot, []).text, "");
  assert.equal(api.extractContextHighlights({ sources })[0].category, "decision");
  assert.equal(api.localMcpInputSchema({ key: "string" }).additionalProperties, false);
  assert.equal(typeof api.runReadOnlyMcp, "function");
  const journal = join(scratch, "events.sqlite");
  const env = { ...process.env, KERNEL_JOURNAL: journal };
  delete env.KERNEL_BIN;
  for (let i = 0; i < 2; i++) {
    const out = execFileSync(
      process.execPath,
      [join(root, "examples", "quickstart.mjs")],
      { cwd: scratch, env, encoding: "utf8" },
    );
    assert.match(out, /Hello from Agent Kernel/);
  }
  const db = new DatabaseSync(journal, { readOnly: true });
  try {
    const closed = db
      .prepare(
        "SELECT event FROM events WHERE json_extract(event,'$.type')='run.closed'",
      )
      .all()
      .map((row) => JSON.parse(row.event));
    assert.equal(closed.length, 2);
    assert.equal(new Set(closed.map((e) => e.executionId)).size, 2);
    assert.ok(
      closed.every(
        (e) => e.data.outcome === "succeeded" && e.data.cleanup === "confirmed",
      ),
    );
  } finally {
    db.close();
  }
  const workflow = JSON.parse(execFileSync(process.execPath, [
    join(root, "examples", "workflow.mjs"),
  ], { cwd: scratch, env, encoding: "utf8", timeout: 60000 }));
  assert.equal(workflow.status, "succeeded");
  assert.deepEqual(workflow.traces.map((s) => s.inputs), [0, 0, 2]);
  assert.ok(workflow.traces.every((s) => s.cleanup === "confirmed" &&
    s.events > 0 && !s.incomplete && s.durationMs >= 0 && s.summarized === 1));
  const nonexec = join(scratch, "plain"),
    config = join(scratch, "config.json");
  await writeFile(nonexec, "plain", { mode: 0o600 });
  await writeFile(
    config,
    JSON.stringify({
      workspaces: {},
      policies: {},
      backends: { codex: { command: nonexec } },
      acpAgents: { sample: { command: join(scratch, "absent") } },
      bridgeAgents: {
        echo: {
          program: { command: process.execPath, args: ["not-printed"] },
          capabilities: [],
        },
      },
    }),
  );
  // Verify the service and JS transport shipped together, including internal
  // imports that an npm exports check alone would not exercise.
  const service = api.createKernelServer({ binary, config });
  try {
    const open = () => service.createClient({ commitEvent: () => assert.fail("unexpected event") });
    const first = await open();
    await first.close();
    const second = await open();
    try {
      assert.ok(first.pid > 0 && first.pid === second.pid);
    } finally {
      await second.close();
    }
  } finally {
    await service.close();
  }
  const result = execFileSync(
    binary,
    ["doctor", "--json", "--config", config],
    { encoding: "utf8" },
  );
  const report = JSON.parse(result);
  assert.equal(report.backends.codex.state, "not_executable");
  assert.equal(report.acpAgents.sample.state, "missing");
  assert.equal(report.bridgeAgents.echo.state, "installed_unverified");
  assert.ok(!result.includes("not-printed"));
  console.log(
    "PASS unpacked worker, two SQLite executions and doctor diagnostics",
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}

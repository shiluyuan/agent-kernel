// Offline acceptance. The real Host and Worker run a deterministic bridge.
// Usage: AGENT_KERNEL_HOST=/path/to/agent-kernel-host node target/ts-runtime/scripts/check-app-examples.mjs
import assert from "node:assert/strict";
import { randomInt, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";


const repo = resolve(process.env.KERNEL_SOURCE_ROOT ?? fileURLToPath(new URL("../../..", import.meta.url)));
const { AgentApp } = (await import(
  join(repo, "bindings/node/dist/managed/index.mjs"),
)) as { AgentApp: any };
const { deployment } = (await import(
  join(repo, "target/ts-runtime/test/fixtures/managed-deployment.mjs"),
)) as { deployment: any };
const binary = resolve(process.env.KERNEL_HOST_BIN ?? process.env.AGENT_KERNEL_HOST ??
  join(repo, "target/debug/agent-kernel-host"));
const root = await mkdtemp(join(tmpdir(), "kernel-managed-"));
const appDir = join(repo, "examples/apps/gewu");
const db = join(root, "node.sqlite");
const calls = [], hooks = [];
const markers = new Set();
// These inputs stay in the tool process until query_metrics runs. Choosing
// a multiple of 100 keeps the oracle independent of rounding rules.
const hundreds = randomInt(1010, 9999);
const percent = randomInt(1, 91);
const baseline = hundreds * 100;
const decrease = hundreds * percent;
const current = baseline - decrease;
const amount = (value) => value.toLocaleString("en-US") + " 元";
const cases = {
  compare: "基期 100,000 元，本期 85,000 元，减少 15,000 元，下降 15%。现有证据无法确定原因。",
  random: `基期 ${amount(baseline)}，本期 ${amount(current)}，减少 ${amount(decrease)}，下降 ${percent}%。现有证据无法确定原因。`,
  zero: "基期 0 元，本期 85,000 元，增加 85,000 元，基期为零，相对变化无定义。现有证据无法确定原因。",
  missing: "缺少独立证据，暂不比较。",
  mismatch: "金额口径不一致，暂不比较。",
  invalid: "指标数值无效，暂不比较。",
};

function builder(path, missing = false, directory = appDir) {
  const bind = AgentApp.builder(directory, { binary, db, deployment: path });
  for (const name of ["query_metrics", "lookup_definition"]) {
    if (missing && name === "query_metrics") continue;
    bind.tool(name, async ({ metric, scope, scenario }) => {
      calls.push(name);
      assert.equal(scope, "aggregate");
      if (metric === "demo_visits") return { count: 42 };
      assert.equal(metric, "revenue");
      assert.ok(Object.hasOwn(cases, scenario));
      if (name === "query_metrics") {
        if (scenario === "random") {
          return { metric, baseline, current, unit: "CNY", ref: "metrics:revenue-" + randomUUID() };
        }
        return {
          metric, baseline: scenario === "zero" ? 0 : 100000,
          current: scenario === "invalid" ? null : 85000,
          unit: "CNY", ref: "metrics:revenue-" + randomUUID(),
        };
      }
      const reply: { metric: string; unit: string; ref?: string } = {
        metric, unit: scenario === "mismatch" ? "USD" : "CNY",
      };
      if (scenario !== "missing") reply.ref = "definition:revenue-" + randomUUID();
      return reply;
    });
  }
  return bind.hook("confirm_scope", async (event) => {
    hooks.push(event);
    assert.equal(event.event, "PreToolUse");
    return { decision: event.arguments.scope === "aggregate" ? "allow" : "deny" };
  });
}

// Verify independently of the bridge and SDK. Recover the two references from
// the child tool ledger, compare the summaries, then require one parent answer.
function inspectChildren(path, scenario, selected?: string) {
  const sqlite = new DatabaseSync(path, { readOnly: true });
  try {
    const parent = selected ?? sqlite.prepare(
      "SELECT run_id FROM ak_rust_v1_parents WHERE closed=1"
    ).get().run_id;
    const children = sqlite.prepare(
      "SELECT c.role,c.child_id,c.run_id,c.summary,c.state,c.charged,c.reservation," +
      "r.status AS run_status,t.status AS tool_status,t.operation_id,t.result " +
      "FROM ak_rust_v1_children c JOIN ak_rust_v1_parents p ON p.parent_key=c.parent_key " +
      "JOIN ak_host_v1_runs r ON r.run_id=c.run_id AND r.session_id=c.child_id " +
      "JOIN ak_host_v1_tools t ON t.lease_key=r.lease_key WHERE p.run_id=? ORDER BY c.role"
    ).all(parent);
    assert.equal(sqlite.prepare(
      "SELECT count(*) n FROM ak_rust_v1_children c JOIN ak_rust_v1_parents p " +
      "ON p.parent_key=c.parent_key WHERE p.run_id=?"
    ).get(parent).n, 2);
    assert.deepEqual(children.map((row) => row.role), ["analyst", "reviewer"]);
    for (const field of ["child_id", "run_id", "operation_id"]) {
      assert.equal(new Set(children.map((row) => row[field])).size, 2);
    }
    const evidence = [];
    for (const row of children) {
      assert.equal(row.state, "succeeded");
      assert.equal(row.run_status, "succeeded");
      assert.equal(row.tool_status, "succeeded");
      assert.equal(row.reservation, 1000);
      assert.equal(row.charged, row.reservation, "no usage report, so retain the reservation");
      const { ref } = JSON.parse(String(row.result)) as { ref?: string };
      const summary = JSON.parse(String(row.summary)) as { evidence: string[] };
      if (scenario === "missing" && row.role === "reviewer") {
        assert.equal(ref, undefined);
        assert.deepEqual(summary.evidence, []);
        continue;
      }
      assert.match(ref, row.role === "analyst" ? /^metrics:revenue-/ : /^definition:revenue-/);
      assert.equal(markers.has(ref), false, "the receipt must be generated by this call");
      markers.add(ref);
      assert.deepEqual(summary.evidence, [ref]);
      evidence.push(ref);
    }
    const messages = sqlite.prepare(
      "SELECT json_extract(payload,'$.data.text') text FROM ak_host_v1_events " +
      "WHERE json_extract(payload,'$.runId')=? AND json_extract(payload,'$.type')='message.completed'"
    ).all(parent);
    const text = [cases[scenario], ...evidence.map((ref) => "[" + ref + "]")].join(" ");
    assert.deepEqual(messages.map((row) => row.text), [text]);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM ak_host_v1_runs WHERE status='running'").get().n, 0);
    return { parent, text, evidence, childId: children[0].child_id, childRun: children[0].run_id };
  } finally {
    sqlite.close();
  }
}

async function checkNode(path, trace, settings) {
  const rejected = join(root, "missing-capability.json");
  const limited = structuredClone(settings);
  delete limited.grants["system-prompt"];
  await writeFile(rejected, JSON.stringify(limited));
  await assert.rejects(builder(rejected).build(), (e: unknown) =>
    (e as { code?: string }).code?.toLowerCase() === "policy_denied");
  await assert.rejects(builder(path, true).build(), (e: unknown) =>
    ["BINDING_MISSING", "SKILL_DEPENDENCY_MISSING"].includes((e as { code?: string }).code ?? ""));
  const writeConfig = join(root, "write-tools.json");
  const writePolicy = JSON.parse(await readFile(settings.config, "utf8"));
  writePolicy.policies.readonly.toolDescriptors.query_metrics.sideEffects = ["write"];
  await writeFile(writeConfig, JSON.stringify(writePolicy));
  await writeFile(rejected, JSON.stringify({ ...settings, config: writeConfig }));
  await assert.rejects(builder(rejected).build(), { code: "POLICY_DENIED" });
  assert.equal(await readFile(trace, "utf8"), "", "preflight dispatched input");

  let app = await builder(path).build();
  const start = (input) => app.start(input, { requestId: "req-" + input, input });
  try {
    const preview = await app.preview();
    assert.deepEqual(Object.keys(preview.profiles).sort(), ["analyst", "primary", "reviewer"]);
    assert.equal((await (await start("hello")).result()).text, "你好！");
    assert.equal(calls.length, 0);
    const simple = await start("simple");
    const answer = await simple.result();
    assert.equal(answer.status, "succeeded");
    assert.equal(answer.text, "visits=42");
    assert.deepEqual(calls, ["query_metrics"]);
    assert.doesNotMatch(await readFile(trace, "utf8"), /"tool":"delegate"/);
    const restricted = await start("restricted");
    assert.equal((await restricted.result()).text, "denied");
    assert.equal(calls.length, 1, "hook denial reached the business tool");
    assert.equal(hooks.at(-1).arguments.scope, "private");

    const cancellable = await start("cancel");
    let interrupted = false;
    for await (const event of cancellable.events()) {
      if (event.type !== "message.delta") continue;
      assert.equal(event.data.text, "awaiting cancellation");
      await cancellable.cancel();
      interrupted = true;
      break;
    }
    assert.ok(interrupted);
    assert.equal((await cancellable.result()).status, "cancelled");

    const comparison = await start("compare");
    const subscriber = comparison.events();
    const first = await subscriber.next();
    await subscriber.return();
    assert.ok(first.value.sequence > 0);
    const receipt = await comparison.result();
    assert.equal(receipt.status, "succeeded");
    assert.ok(receipt.text.startsWith(cases.compare));
    assert.deepEqual(calls.slice(1).sort(), ["lookup_definition", "query_metrics"]);
    assert.deepEqual(hooks.slice(2).map((item) => item.role).sort(), ["analyst", "reviewer"]);

    // A fresh process and a real SQLite connection must see the original run.
    await app.close();
    const before = await readFile(trace, "utf8");
    app = await builder(path).build();
    const replay = await start("compare");
    assert.equal(replay.created, false);
    assert.equal(replay.runId, comparison.runId);
    assert.deepEqual(await replay.result(), receipt);
    const rows = [];
    for await (const event of replay.events(first.value.sequence)) {
      assert.equal(event.runId, comparison.runId);
      assert.ok(event.sequence > (rows.at(-1)?.sequence ?? first.value.sequence));
      rows.push(event);
    }
    assert.equal(rows.at(-1).sequence, receipt.cursor);
    assert.equal(rows.at(-1).type, "run.status");
    assert.doesNotMatch(JSON.stringify(rows), /executionId|runtimeSequence|nativeSessionId|operationId/);
    await assert.rejects(app.start("compare", { requestId: "req-compare", input: "changed" }),
      { code: "CONFLICT" });
    assert.equal(await readFile(trace, "utf8"), before, "reconnect led to new dispatch");
    const report = inspectChildren(db, "compare", comparison.runId);
    assert.equal(receipt.text, report.text);
    await assert.rejects(app.resume(report.childId, report.childRun).result(), { code: "NOT_FOUND" });
    await assert.rejects(app.start(report.childId, { requestId: "bypass", input: "simple" }),
      { code: "NOT_FOUND" });
    assert.equal(await readFile(trace, "utf8"), before);
    for (const scenario of ["random", "zero", "missing", "mismatch", "invalid"]) {
      const run = await app.start(randomUUID(), { requestId: randomUUID(), input: scenario });
      const result = await run.result();
      assert.equal(result.status, "succeeded");
      assert.equal(result.text, inspectChildren(db, scenario, run.runId).text);
    }
    return { parent: report.parent, evidence: report.evidence };
  } finally {
    await app.close();
  }
}

async function checkChildProfile(settings, trace) {
  const dir = join(root, "split-app");
  await cp(appDir, dir, { recursive: true });
  const yaml = join(dir, "agent.yaml");
  const manifest = (await readFile(yaml, "utf8")).replace("- id: reviewer",
    "- id: reviewer\n      profileRef: review-profile");
  await writeFile(yaml, manifest);
  const config = join(root, "split-worker.json");
  const path = join(root, "split-deployment.json");
  const worker = JSON.parse(await readFile(settings.config, "utf8"));
  const grants = { ...settings.grants };
  delete grants["controlled-delegation"];
  const secondary = { id: "review-profile", revision: "review-1", backend: "bridge-v1",
    agentRef: "review-engine", workspaceRef: "demo", policyRef: "review", grants };
  worker.bridgeAgents["review-engine"] = structuredClone(worker.bridgeAgents.fixture);
  const policy = worker.policies.review = structuredClone(worker.policies.readonly);
  policy.bridgeAgents = ["review-engine"];
  delete policy.tools.query_metrics;
  delete policy.toolDescriptors.query_metrics;
  await writeFile(path, JSON.stringify({ ...settings, config, childProfiles: [secondary] }));
  const descriptor = policy.toolDescriptors.lookup_definition;
  descriptor.sideEffects = ["write"];
  await writeFile(config, JSON.stringify(worker));
  const before = await readFile(trace, "utf8");
  await assert.rejects(builder(path, false, dir).build(), { code: "POLICY_DENIED" });
  assert.equal(await readFile(trace, "utf8"), before);
  descriptor.sideEffects = ["read"];
  await writeFile(config, JSON.stringify(worker));
  const app = await builder(path, false, dir).build();
  try {
    const run = await app.start("split", { requestId: randomUUID(), input: "compare" });
    const result = await run.result();
    assert.equal(result.status, "succeeded");
    assert.equal(result.text, inspectChildren(db, "compare", run.runId).text);
    const events = (await readFile(trace, "utf8")).slice(before.length).trim().split("\n")
      .map((line) => JSON.parse(line) as { action: string; role: string; agentRef: string });
    const used = events.filter((event) => event.action === "prepare");
    assert.deepEqual(used.map((event) => [event.role, event.agentRef]).sort(), [
      ["analyst", "fixture"], ["primary", "fixture"], ["reviewer", "review-engine"],
    ]);
  } finally {
    await app.close();
  }
}

async function checkExample(path, language) {
  const database = join(root, language + ".sqlite");
  const env = { PATH: process.env.PATH, AGENT_KERNEL_HOST: binary,
    PYTHONPATH: join(repo, "bindings/python"), PYTHONDONTWRITEBYTECODE: "1" };
  const options = { cwd: repo, encoding: "utf8" as const, timeout: 45000, env };
  let out;
  if (language === "python") {
    out = execFileSync(process.env.PYTHON ?? "python3", [join(repo, "examples/python/gewu.py"),
      "--db", database, "--deployment", path, "--question", "compare"], options);
  } else {
    const modules = join(root, "node_modules/@shiluyuan");
    const main = join(root, "gewu.mts");
    await mkdir(modules, { recursive: true });
    await symlink(join(repo, "bindings/node"), join(modules, "agent-kernel-client"), "dir");
    await copyFile(join(repo, "examples/typescript/gewu.mts"), main);
    out = execFileSync(process.execPath, [main, path, database, "compare"], options);
  }
  const { parent, text, evidence } = inspectChildren(database, "compare");
  assert.ok(out.includes(text));
  return { parent, evidence };
}

try {
  const { path, trace, settings } = await deployment(root);
  try {
    const node = await checkNode(path, trace, settings);
    await checkChildProfile(settings, trace);
    const python = await checkExample(path, "python");
    const typescript = await checkExample(path, "typescript");
    console.log(JSON.stringify({ engine: "deterministic bridge-v1 fixture", application: "gewu",
      node, python, typescript, verified: ["preflight", "write refusal", "greeting", "simple",
        "hook denial", "role denial", "child ID refusal", "role profile selection", "nested and third delegation refusal",
        "cancellation", "two child runs", "reconnect", "request conflict", ...Object.keys(cases)] }));
  } catch (error) {
    console.error((await readFile(trace, "utf8")).trim().split("\n").slice(-15).join("\n"));
    throw error;
  }
} finally {
  await rm(root, { recursive: true, force: true });
}

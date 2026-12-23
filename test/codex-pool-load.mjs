// The Codex processes are real. Hold 100 loopback Responses requests open,
// cancel ten of them, then send unique receipts in reverse order.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  createKernelClient,
  createRuntimePool,
} from "../bindings/node/index.mjs";
import { goRuntime } from "./support/go-runtime.mjs";
import { model } from "./support/go-relay.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const base = resolve(import.meta.dirname, "..");
const binary = resolve(
  process.env.KERNEL_BIN ?? join(base, "target/release/agent-kernel"),
);
const codex = resolve(
  process.env.KERNEL_CODEX_BIN ??
    join(base, "bridges/codex-cli/node_modules/.bin/codex"),
);
const root = await mkdtemp(join(tmpdir(), "kernel-codex-load-"));
const token = randomUUID(),
  config = join(root, "worker.json");
const pool = createRuntimePool({
  maxWorkers: 4,
  maxPerRuntime: 25,
  maxActive: 100,
});
const cases = Array.from({ length: 100 }, (_, i) => ({
  code: "input-" + randomUUID(),
  text: "reply-" + randomUUID(),
  events: [],
  stop: i % 10 === 0,
}));
const errors = [];
const gateway = createServer(async (req, res) => {
  res.on("error", () => {});
  try {
    assert.equal(req.url, "/v1/responses");
    assert.equal(req.method, "POST");
    assert.ok(req.headers.authorization === "Bearer " + token);
    let body = "";
    for await (const part of req) body += part;
    const data = JSON.parse(body);
    assert.equal(data.model, model);
    assert.equal(data.stream, true);
    const matches = cases.filter((c) => body.includes(c.code));
    assert.equal(matches.length, 1, "Missing or crossed request");
    const [c] = matches;
    assert.ok(!c.res, "Duplicate submission");
    c.res = res;
    res.once("close", () => {
      c.disconnected = true;
    });
  } catch (e) {
    errors.push(e);
    res.writeHead(400).end();
  }
});
async function until(predicate) {
  const end = performance.now() + 90000;
  while (!predicate()) {
    if (errors.length) throw errors[0];
    assert.ok(
      performance.now() < end,
      "Timed out waiting for concurrent model requests or cancellation",
    );
    await wait(15);
  }
}
async function run(c) {
  const spec = {
    backend: "codex",
    model,
    epoch: "1",
    sessionId: randomUUID(),
    runId: randomUUID(),
    executionId: randomUUID(),
    policyRef: "main",
    workspaceRef: "project",
    requiredCapabilities: ["stream"],
    input: c.code,
  };
  c.spec = spec;
  c.client = await createKernelClient({
    binary,
    config,
    env: {},
    runtimePool: pool,
    runtimeSpec: spec,
    runtimeOwnerId: "local",
    commitEvent: (e) => c.events.push(e),
  });
  try {
    await c.client.start(spec);
    c.end = await c.client.completion;
    assert.equal(c.end.data.outcome, c.stop ? "cancelled" : "succeeded");
    assert.equal(c.end.data.cleanup, "confirmed");
  } finally {
    await c.client.close();
  }
}
const select = (c, type) => c.events.filter((e) => e.type === type);
const tasks = [];
const pids = new Set();
const started = performance.now();
let barrierMs;
try {
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  const { program, cwd } = await goRuntime(
    "codex",
    root,
    { origin: "http://127.0.0.1:" + gateway.address().port, token },
    undefined,
    codex,
  );
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: cwd },
      backends: { codex: program },
      policies: {
        main: {
          backends: ["codex"],
          workspaces: ["project"],
          codexSandbox: "read-only",
          capabilities: ["stream", "native-resume"],
        },
      },
      timeoutSeconds: 150,
    }),
    { mode: 0o600 },
  );
  for (const c of cases) tasks.push(run(c).catch((e) => errors.push(e)));
  await until(() => cases.every((c) => c.res));
  barrierMs = Math.round(performance.now() - started);
  assert.ok(cases.every((c) => !c.disconnected && !c.end));
  assert.deepEqual(
    pool.stats().runtimes.map((r) => r.active),
    [25, 25, 25, 25],
  );
  const stops = cases.filter((c) => c.stop);
  await Promise.all(stops.map((c) => c.client.cancel()));
  await until(() => stops.every((c) => c.disconnected && c.end));
  const peers = cases.filter((c) => !c.stop);
  assert.ok(peers.every((c) => !c.disconnected && !c.end));
  for (const c of peers.toReversed())
    sendTextResponse(c.res, model, c.text, randomUUID());
  await Promise.all(tasks);
  if (errors.length) throw errors[0];
  const nativeIds = new Set();
  for (const c of cases) {
    for (const e of c.events) {
      assert.equal(e.sessionId, c.spec.sessionId);
      assert.equal(e.executionId, c.spec.executionId);
      assert.equal(e.runId, c.spec.runId);
    }
    assert.equal(select(c, "run.closed").length, 1);
    assert.equal(select(c, "runtime.session_bound").length, 1);
    const id = select(c, "runtime.session_bound")[0].data.nativeSessionId;
    assert.ok(id);
    nativeIds.add(id);
    const pid = select(c, "runtime.process_bound")[0].data.pid;
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    pids.add(pid);
    const answers = select(c, "message.completed");
    assert.deepEqual(
      answers.map((e) => e.data.text),
      c.stop ? [] : [c.text],
    );
    assert.equal(
      select(c, "message.delta")
        .map((e) => e.data.text)
        .join(""),
      c.stop ? "" : c.text,
    );
  }
  assert.equal(nativeIds.size, 100);
  assert.equal(pids.size, 4);
} finally {
  gateway.closeAllConnections();
  gateway.close();
  await Promise.allSettled(
    cases.filter((c) => c.client && !c.end).map((c) => c.client.cancel()),
  );
  await Promise.allSettled(tasks);
  await pool.close();
  await rm(root, { recursive: true, force: true });
}
for (const pid of pids)
  assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
for (const key of ["workers", "active", "pending", "unconfirmedExits"])
  assert.equal(pool.stats()[key], 0);
console.log(
  "PASS native Codex with loopback SSE, 100 active sessions, 10 cancels, 90 exact replies, all processes exited",
  { barrierMs },
);

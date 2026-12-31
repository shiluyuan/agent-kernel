// Opt-in and billable. Use a synthetic, dedicated Codex configuration.
// Neither the original deployment file nor its policies are changed.
import {
  createKernelServer,
  createCanonicalEventLog,
} from "../bindings/node/dist/index.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";

const { KERNEL_LIVE_CONFIG, KERNEL_MODEL } = process.env;
assert.ok(KERNEL_LIVE_CONFIG && KERNEL_MODEL);
const config = JSON.parse(await readFile(KERNEL_LIVE_CONFIG, "utf8"));
const dir = await mkdtemp(join(tmpdir(), "ak-deadline-"));
const policy = config.policies.default;
policy.toolTimeoutMs = 5000;
policy.toolDescriptors = {
  ...policy.toolDescriptors,
  lookup: {
    ...policy.toolDescriptors?.lookup,
    timeoutMs: 150,
  },
};
const spec = {
  backend: "codex",
  model: KERNEL_MODEL,
  sessionId: randomUUID(),
  runId: randomUUID(),
  executionId: randomUUID(),
  epoch: "1",
  workspaceRef: "project",
  policyRef: "default",
  requiredCapabilities: ["callback-tools"],
  tools: [{ name: "lookup", transport: "callback" }],
  input:
    'Call lookup exactly once with word "plum". No retries. Only if its returned status is unknown, respond with the single word UNKNOWN. Otherwise return its exact result. No explanation.',
};
const log = createCanonicalEventLog(spec);
const events = [];
const lateReceipt = randomUUID();
let calls = 0,
  started,
  aborted,
  finalAt,
  service,
  client;
try {
  const file = join(dir, "config.json");
  await writeFile(file, JSON.stringify(config), { mode: 0o600 });
  service = createKernelServer({
    config: file,
    binary: resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel"),
    maxWorkers: 1,
    maxIdleWorkers: 0,
  });
  client = await service.createClient({
    commitEvent(e) {
      if (log.record(e).accepted) events.push(e);
      if (e.type === "message.completed") finalAt = performance.now();
    },
    async invokeTool(p, signal) {
      calls++;
      assert.equal(p.input.word, "plum");
      started = performance.now();
      signal.addEventListener(
        "abort",
        () => {
          aborted = performance.now();
        },
        { once: true },
      );
      // Simulate an external operation that settles even after cancellation.
      await delay(950);
      return { status: "succeeded", output: lateReceipt };
    },
  });
  const plan = await client.preview(spec);
  assert.equal(plan.valid, true, plan.reason);
  assert.equal(plan.tools[0].timeoutMs, 150);
  assert.ok(!events.length && !calls);
  await client.start(spec);
  const end = await client.completion;
  const result = events
    .filter((e) => e.type === "message.completed")
    .map((e) => e.data.text)
    .join("\n");
  assert.equal(calls, 1);
  assert.equal(end.data.outcome, "succeeded");
  assert.equal(end.data.cleanup, "confirmed");
  assert.ok(aborted - started < 900 && aborted < finalAt);
  assert.match(result, /UNKNOWN/);
  assert.ok(!result.includes(lateReceipt));
  console.log({
    model: KERNEL_MODEL,
    calls,
    abortedMs: Math.round(aborted - started),
    lateSuppressed: true,
  });
} finally {
  try {
    try {
      await client?.close();
    } finally {
      await service?.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

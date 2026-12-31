// Explicit opt-in, billable. Requires an isolated project with Codex, DSH,
// the default policy and native-resume. Only synthetic facts are sent.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { createAgentHost } from "../bindings/host/dist/core.mjs";
import { openSqliteStore } from "../bindings/host/dist/storage/store.mjs";
import { createKernelClient } from "../bindings/node/dist/client.mjs";
import { createRuntimeManager, createRuntimePool, createRuntimeProfile } from "../bindings/node/dist/server.mjs";
import { DatabaseSync } from "node:sqlite";
import { createContextStore, createSessionContext } from "../bindings/node/dist/context.mjs";

const { KERNEL_LIVE_CONFIG: config, KERNEL_MODEL: model } = process.env;
assert.ok(config && model, "Set KERNEL_LIVE_CONFIG and KERNEL_MODEL");
const binary = resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel");
const dir = await mkdtemp(join(tmpdir(), "host-policy-"));
const sessionId = randomUUID();
const pool = createRuntimePool({ maxActive: 2, maxWorkers: 2, maxPerOwner: 1, idleMs: 180000 });
const execution = {
  backend: "codex", model, workspaceRef: "project", policyRef: "default",
  requiredCapabilities: ["stream", "native-resume"],
};
const markers = new Map(["first", "second"].map(owner => [owner, "P-" + randomUUID().slice(0, 12)]));
const context = createSessionContext({
  tenantId: "first", subjectId: "member", sessionId,
  workspaceRef: execution.workspaceRef, policyRef: execution.policyRef,
});
const settings = { clientOptions: { binary, config, runtimePool: pool }, resume: true, execution };
const bound = new Map();
const errors = [];
let store, host, peak = 0;
async function open() {
  store = await openSqliteStore(join(dir, "store.sqlite"));
  host = await createAgentHost({
    store, configure: () => settings,
    onError(e) { errors.push(e.code ?? e.name); },
    createClient(options) {
      const owner = options.runtimeOwnerId;
      return createKernelClient({
        ...options,
        async commitEvent(e) {
          await options.commitEvent(e);
          peak = Math.max(peak, pool.stats().active);
          if (e.type === "runtime.session_bound") {
            const ids = bound.get(owner) ?? [];
            ids.push(e.data.nativeSessionId);
            bound.set(owner, ids);
          }
        },
      });
    },
  });
}

async function turn(ownerId, input, expected) {
  const scope = { ownerId, sessionId };
  const { runId } = await host.start(scope, { input, clientRequestId: randomUUID() });
  const end = performance.now() + 180000;
  const events = [];
  let after = 0;
  for (;;) {
    const page = await host.history(scope, { after });
    events.push(...page.events.filter(e => e.runId === runId));
    after = page.cursor;
    if (!page.hasMore && !page.active) break;
    assert.ok(performance.now() < end, "live host timeout");
    if (!page.hasMore) await sleep(50);
  }
  assert.deepEqual(errors, []);
  assert.equal(events.at(-1)?.data.status, "succeeded");
  const answer = events.filter(e => e.type === "message.completed" && e.data.role === "assistant")
    .map(e => e.data.text).join("\n");
  for (const value of expected) assert.ok(answer.includes(value), "missing expected project fact");
  for (const [owner, marker] of markers)
    if (owner !== ownerId) assert.ok(!JSON.stringify(events).includes(marker), "cross-owner leak");
  if (ownerId === "first") context.append({ id: runId, user: input, assistant: answer });
}

// A failed switch must leave the original lease usable. Both the original
// and the subsequent valid continuation must produce a real assistant reply.
async function verifySwitch() {
  const manager = createRuntimeManager({ binary, config, runtimePool: pool });
  const answers = [];
  const reference = "S-" + randomUUID().slice(0, 12);
  const identity = { ...execution, ownerId: "switch", sessionId, requiredCapabilities: ["stream"] };
  const profile = createRuntimeProfile(identity);
  const next = createRuntimeProfile({ ...identity, backend: "dsh" });
  const request = (epoch, input) => ({ executionId: randomUUID(), runId: randomUUID(), epoch, input });
  const start = request("2", "Return only my project reference. No tools.");
  try {
    const prior = await manager.open({
      profile,
      commitEvent(e) {
        if (e.type === "message.completed" && e.data.phase !== "commentary") answers.push(e.data.text);
      },
    });
    const user = { role: "user", content: "Remember project reference " + reference + ". Reply ACK. No tools." };
    await assert.rejects(manager.continue(prior, {
      profile: next, history: Array(129).fill(user), start,
    }), /message limit/);
    const switchOptions = { profile: next, history: [user], start };
    await assert.rejects(manager.continue(prior, {
      ...switchOptions, runtimeSignal: AbortSignal.abort(),
    }), { code: "RUNTIME_CANCELLED" });
    await assert.rejects(manager.continue(prior, {
      ...switchOptions, route: { binary: "" },
    }), TypeError);
    const denied = createRuntimeProfile({ ...identity, backend: "dsh", policyRef: "unconfigured-" + randomUUID() });
    await assert.rejects(manager.continue(prior, {
      ...switchOptions, profile: denied,
    }), { code: "RUNTIME_PREVIEW_REJECTED" });
    assert.equal(manager.stats().sessions, 1);
    await prior.client.start({ ...profile.runtimeSpec, ...request("1", user.content) });
    assert.equal((await prior.client.completion).data.outcome, "succeeded");
    assert.ok(answers.at(-1)?.includes("ACK"));
    const resumed = await manager.continue(prior, {
      profile: next,
      transcript: [
        { kind: "message", ...user },
        { kind: "message", role: "assistant", content: answers.at(-1) },
      ],
      start,
    });
    assert.equal((await resumed.client.completion).data.outcome, "succeeded");
    assert.ok(answers.at(-1)?.includes(reference));
    console.log(JSON.stringify({ oversizeRejected: true, preCancelled: true, invalidRoute: true, deniedPolicy: true, originalUsable: true, switched: true, verified: true }));
  } finally {
    await manager.close();
  }
}

try {
  await open();
  await Promise.all(Array.from(markers, ([owner, marker]) =>
    turn(owner, "Remember project reference " + marker + ". Reply only ACK. No tools.", ["ACK"])));
  assert.equal(peak, 2);
  assert.equal(pool.stats().launched, 2);
  assert.notEqual(bound.get("first")?.[0], bound.get("second")?.[0]);
  await host.close();
  await store.close();
  await open();
  await Promise.all(Array.from(markers, ([owner, marker]) =>
    turn(owner, "Reply only with the project reference I gave you earlier. No tools.", [marker])));
  for (const owner of markers.keys()) {
    const ids = bound.get(owner);
    assert.equal(ids.length, 2);
    assert.ok(ids[0] && ids[0] === ids[1], "lost native binding");
  }
  assert.equal(pool.stats().reused, 2);
  console.log(JSON.stringify({ owners: 2, peak, sqliteReopen: true, verified: true }));

  const memory = "B-" + randomUUID().slice(0, 12);
  context.remember("build reference", memory);
  const db = new DatabaseSync(join(dir, "context.sqlite"));
  const contexts = createContextStore(db);
  const expectedRevision = contexts.save(context);
  const recent = contexts.loadPage(context.scope, { limit: 1, expectedRevision });
  assert.equal(recent.totalTurns, 2);
  assert.equal(recent.nextBefore, 1);
  const options = {
    maxMessages: 2, maxBytes: 1024, memoryKeys: ["build reference"], expectedRevision,
    incrementalSummary: { key: "project-reference-v1", summarize: ({ turns }) => turns[0].user.split(".")[0] },
  };
  const target = {
    ...execution, sessionId, backend: "dsh", requiredCapabilities: ["stream"],
  };
  const initial = await contexts.prepare(context.scope, target, options);
  db.close();
  const reopened = new DatabaseSync(join(dir, "context.sqlite"));
  options.incrementalSummary.summarize = () => assert.fail("missed durable checkpoint");
  const prepared = await createContextStore(reopened).prepare(context.scope, target, options);
  reopened.close();
  assert.deepEqual(prepared, initial);
  assert.equal(prepared.stats.keptTurns, 0);
  assert.equal(prepared.stats.summarizedTurns, 2);
  assert.equal(prepared.stats.memories, 1);
  settings.resume = false;
  settings.execution = prepared.execution;
  await turn("first", "Give both the project reference and build reference, exactly. No tools.",
    [markers.get("first"), memory]);
  console.log(JSON.stringify({ backend: "dsh", checkpointReused: true, ...prepared.stats, verified: true }));
  await verifySwitch();
} finally {
  await host?.close();
  await pool.close();
  await store?.close();
  await rm(dir, { recursive: true, force: true });
}

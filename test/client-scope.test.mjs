import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const spec = { executionId: "e", epoch: "ep", runId: "r", sessionId: "s" };
const peer = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
for await (const { id, method, params } of (async function* () {
  for await (const line of createInterface({ input:process.stdin })) yield JSON.parse(line);
})()) {
  send({ id, result: { method, params } });
  if (method === "run.start") {
    for (const patch of params.frames) {
      send({ method:"runtime.event", params:{
        ...${JSON.stringify(spec)}, eventVersion:1, type:"message.delta",
        scope:"run", data:{text:"x"}, runtimeSequence:"1", ...patch
      } });
    }
  }
  if (method === "kernel.shutdown") break;
}`;
async function withPeer(fn) {
  const root = await mkdtemp(join(tmpdir(), "scope-"));
  const binary = join(root, "peer.mjs");
  try {
    await writeFile(binary, peer, { mode: 0o700 });
    const commits = [];
    const client = await createKernelClient({
      binary,
      config: "-",
      commitEvent: async (e) => commits.push(e),
      // Process startup can briefly exceed the old 2.5s budget when the
      // complete Node suite is running in parallel. The production default
      // is already 20s, so keep this contract test below that while avoiding
      // a false failure caused by host scheduling jitter.
      closeTimeoutMs: 5000,
      requestTimeoutMs: 5000,
    });
    try {
      await fn(client, commits);
    } finally {
      await client.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
test(
  "reject foreign or ambiguous envelopes before delivery",
  { timeout: 60000 },
  async () => {
    for (const [patch, error] of [
      [{ sessionId: "other" }, /scope/],
      [{ runId: "other" }, /scope/],
      [{ scope: "session" }, /scope/],
      [{ scope: "tenant" }, /scope/],
      [{ scope: "session", runId: null, type: "run.closed" }, /scope/],
      [{ type: "session.state_observed" }, /scope/],
      [{ eventVersion: 2 }, /version/],
      [{ runtimeSequence: "2" }, /Gap/],
      ...[1, null, "0", "01", "+1", " 1", "0x1", "18446744073709551616"].map(
        (runtimeSequence) => [{ runtimeSequence }, /sequence/],
      ),
    ]) {
      await withPeer(async (client, commits) => {
        await client.start({ ...spec, frames: [patch] });
        await assert.rejects(client.completion, error);
        assert.equal(commits.length, 0);
      });
    }
  },
);
test("preserve lease across retries, replay and allowed session events", async () => {
  await withPeer(async (client, commits) => {
    const original = { ...spec, frames: [] };
    await client.start(original);
    original.runId = "other";
    await assert.rejects(client.start(original), /already bound/);
    await assert.rejects(
      client.start({ ...spec, sessionId: "other" }),
      /already bound/,
    );
    await client.start({
      ...spec,
      frames: [
        {},
        {},
        {
          scope: "session",
          runId: null,
          type: "usage.observed",
          runtimeSequence: "2",
        },
        { type: "run.closed", runtimeSequence: "3" },
      ],
    });
    await client.completion;
    assert.deepEqual(
      commits.map((e) => e.runtimeSequence),
      ["1", "1", "2", "3"],
    );
  });
});
test("invalid request timeouts fail before spawn", async () => {
  for (const requestTimeoutMs of [0, 1.5, Infinity, 2147483648])
    await assert.rejects(
      createKernelClient({ commitEvent() {}, requestTimeoutMs }),
      /requestTimeoutMs/,
    );
});

test("Rust control contracts bind scope, preserve explicit IDs and generate only command IDs", async () => {
  await withPeer(async client => {
    const scope = { policyRef: "main", workspaceRef: "work" };
    assert.deepEqual(await client.catalog("main", "work"), { method: "kernel.catalog", params: scope });
    assert.deepEqual(await client.getExtension(scope, "ext"), {
      method: "extensions.get", params: { ...scope, id: "ext" },
    });
    const change = { enabled: false };
    assert.deepEqual(await client.applyExtension(scope, 3, change), {
      method: "extensions.apply", params: { ...scope, expectedRevision: 3, change },
    });
    assert.deepEqual(await client.getSkill(scope), { method: "extensions.skill", params: scope });
    assert.deepEqual(await client.listExtensions(scope), { method: "extensions.list", params: scope });
    await client.start({ ...spec, frames: [{ type: "run.closed" }] });
    await client.completion;
    const lease = { executionId: spec.executionId, epoch: spec.epoch };
    assert.deepEqual(await client.replay(), { method: "events.replay", params: { ...lease, after: "0" } });
    assert.deepEqual(await client.steer("turn", "input", "key"), {
      method: "run.steer", params: { ...lease, expectedTurnId: "turn", input: "input", clientRequestId: "key" },
    });
    const calls = [
      [client.cancel(), "run.cancel", { scope: "turn" }],
      [client.injectPrompt("input"), "run.inject", { input: "input" }],
      [client.answer("id", []), "interaction.answer", { requestId: "id", answers: [] }],
      [client.resolveApproval("id", "yes"), "approval.resolve", { requestId: "id", optionId: "yes" }],
    ];
    const ids = new Set();
    for (const [call, method, fields] of calls) {
      const result = await call;
      const { clientRequestId } = result.params;
      assert.match(clientRequestId, /^[a-f0-9-]{36}$/);
      assert.deepEqual(result, { method, params: { ...lease, ...fields, clientRequestId } });
      ids.add(clientRequestId);
    }
    assert.equal(ids.size, calls.length);
    assert.equal(client.close(), client.close());
  });
});

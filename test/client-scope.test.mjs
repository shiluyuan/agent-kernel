import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createKernelClient } from "../bindings/node/index.mjs";

const spec = { executionId: "e", epoch: "ep", runId: "r", sessionId: "s" };
const peer = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const send = data => console.log(JSON.stringify({jsonrpc:"2.0", ...data}));
for await (const { id, method, params } of (async function* () {
  for await (const line of createInterface({ input:process.stdin })) yield JSON.parse(line);
})()) {
  send({ id, result: {} });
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
      closeTimeoutMs: 2500,
      requestTimeoutMs: 2500,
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
  { timeout: 25000 },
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

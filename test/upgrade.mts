// Roll new executions forward and back while an old worker owns a pending approval.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
const [previous, candidate] = process.argv.slice(2);
if (!candidate)
  throw Error("Usage: node target/ts-runtime/test/upgrade.mjs PREVIOUS_DIR CURRENT_DIR");
const clients = [],
  dir = await mkdtemp(join(tmpdir(), "kernel-rollout-"));
const config = join(dir, "kernel.json");
// The previous 0.6.1 archive is intentionally worker-only.  Use the
// candidate TypeScript client to exercise both worker binaries so this test
// validates protocol upgrade and rollback instead of requiring a removed
// legacy JS facade from the old archive.
const createKernelClient = (await import(
  pathToFileURL(join(resolve(candidate), "bindings/node/dist/index.mjs"))
)).createKernelClient;
async function start(distro, input) {
  const root = resolve(distro),
    facts = [];
  const client = await createKernelClient({
    binary: join(root, "bin/agent-kernel"),
    config,
    commitEvent: (event) => facts.push(event),
  });
  clients.push(client);
  const id = randomUUID();
  await client.start({
    backend: "acp-v1",
    policyRef: "p",
    workspaceRef: "w",
    executionId: id,
    epoch: "1",
    runId: id,
    sessionId: id,
    input,
    requiredCapabilities: ["approval"],
  });
  return { client, facts };
}
async function chat(distro, text) {
  const { client, facts } = await start(distro, text);
  assert.deepEqual((await client.completion).data, {
    outcome: "succeeded",
    cleanup: "confirmed",
  });
  assert.equal(
    facts.find((f) => f.type === "message.completed").data.text,
    "echo " + text,
  );
  await client.close();
}
try {
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      policies: {
        p: {
          workspaces: ["w"],
          backends: ["acp-v1"],
          capabilities: ["approval", "stream"],
        },
      },
      backends: {
        "acp-v1": {
          command: process.execPath,
          args: [
            fileURLToPath(new URL("./fixtures/acp-peer.mjs", import.meta.url)),
          ],
        },
      },
      timeoutSeconds: 60,
    }),
  );
  const { client, facts } = await start(previous, "permissions");
  const pending = () => facts.filter((f) => f.type === "approval.requested");
  const until = Date.now() + 20000;
  while (pending().length !== 2 && Date.now() < until) await delay(10);
  assert.equal(pending().length, 2);
  await chat(candidate, "upgraded");
  for (const event of pending()) {
    const id = randomUUID();
    for (let i = 0; i < 2; i++)
      await client.resolveApproval(event.data.requestId, "yes", id);
  }
  assert.equal((await client.completion).data.outcome, "succeeded");
  assert.equal(facts.filter((f) => f.type === "approval.resolved").length, 2);
  await chat(previous, "rolled back");
  console.log(
    "PASS old approval drained on original worker, new execution advanced and rolled back",
  );
} finally {
  await Promise.allSettled(clients.map((c) => c.close()));
  await rm(dir, { recursive: true, force: true });
}

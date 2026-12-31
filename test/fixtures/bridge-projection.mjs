import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createKernelClient } from "../../bindings/node/dist/index.mjs";

export async function runProjection(t, input, backend, peer) {
  const root = await mkdtemp(join(tmpdir(), "kernel-projection-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const config = join(root, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: root },
      backends: { [backend]: { command: process.execPath, args: peer } },
      policies: { p: { backends: [backend], workspaces: ["w"] } },
      timeoutSeconds: 10,
    }),
  );
  const events = [];
  const client = await createKernelClient({
    binary: resolve(process.env.KERNEL_BIN ?? "target/debug/agent-kernel"),
    config,
    commitEvent(e) {
      events.push(e);
    },
  });
  t.after(() => client.close());
  await client.start({
    executionId: "e",
    runId: "r",
    epoch: "1",
    sessionId: "s",
    workspaceRef: "w",
    policyRef: "p",
    requiredCapabilities: [],
    input,
    backend,
  });
  const end = await client.completion;
  assert.equal(end.data.cleanup, "confirmed");
  assert.doesNotMatch(JSON.stringify(events), /PRIVATE|xxxxxx/);
  return { events, outcome: end.data.outcome };
}

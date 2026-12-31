// Linux reference-host benchmark, using the same ACP peer as the protocol tests.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const binary = resolve(process.env.KERNEL_BIN ?? "target/release/agent-kernel");
const dir = await mkdtemp(join(tmpdir(), "kernel-capacity-"));
const cfg = join(dir, "config.json");
const db = new DatabaseSync(join(dir, "journal.sqlite"));
db.exec(
  "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE events(run TEXT, seq TEXT, frame TEXT, PRIMARY KEY(run,seq))",
);
const insert = db.prepare("INSERT INTO events VALUES (?,?,?)");
const percentile = (values, p) =>
  Math.round(
    values.toSorted((a, b) => a - b)[Math.ceil(p * values.length) - 1] * 10,
  ) / 10;
const rss = (pid) =>
  Number(
    readFileSync("/proc/" + pid + "/status", "utf8").match(
      /^VmRSS:\s+(\d+)/m,
    )[1],
  ) / 1024;
async function wave(size, lag, timings) {
  const clients = [],
    states = [];
  try {
    await Promise.all(
      Array.from({ length: size }, async () => {
        const id = randomUUID(),
          start = performance.now();
        const state = { id, approvals: 0 };
        states.push(state);
        const client = await createKernelClient({
          binary,
          config: cfg,
          async commitEvent(event) {
            if (lag) await delay(lag);
            insert.run(
              event.executionId,
              event.runtimeSequence,
              JSON.stringify(event),
            );
            if (event.type === "runtime.process_bound")
              state.peer = event.data.pid;
            if (event.type === "approval.requested" && ++state.approvals === 1)
              timings.first.push(performance.now() - start);
          },
        });
        clients.push(client);
        state.client = client;
        await client.start({
          backend: "acp-v1",
          policyRef: "test",
          workspaceRef: "test",
          executionId: id,
          epoch: "1",
          sessionId: id,
          runId: id,
          input: "permissions",
          requiredCapabilities: ["approval"],
        });
      }),
    );
    const deadline = performance.now() + 30000;
    while (
      !states.every((s) => s.approvals === 2) &&
      performance.now() < deadline
    )
      await delay(5);
    assert.ok(
      states.every((s) => s.approvals === 2),
      "all workers reached approval barrier",
    );
    for (const s of states) {
      timings.worker.push(rss(s.client.pid));
      timings.peer.push(rss(s.peer));
    }
    await Promise.all(
      states.map(async ({ client, peer }) => {
        const start = performance.now();
        await client.cancel();
        const end = await client.completion;
        assert.deepEqual(end.data, {
          outcome: "cancelled",
          cleanup: "confirmed",
        });
        await client.close();
        assert.ok(
          !existsSync("/proc/" + peer) && !existsSync("/proc/" + client.pid),
        );
        timings.cleanup.push(performance.now() - start);
      }),
    );
  } finally {
    await Promise.allSettled(clients.map((c) => c.close()));
  }
}
try {
  await writeFile(
    cfg,
    JSON.stringify({
      workspaces: { test: dir },
      policies: {
        test: {
          workspaces: ["test"],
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
  const waves = [
    [1, 0],
    [4, 0],
    [8, 0],
    [8, 25],
  ];
  if (process.argv.includes("--extended")) waves.push([16, 0], [32, 0]);
  for (const [concurrency, ackDelayMs] of waves) {
    const timings = { first: [], cleanup: [], worker: [], peer: [] };
    for (let i = 0; i < 3; i++) await wave(concurrency, ackDelayMs, timings);
    console.log(
      JSON.stringify({
        concurrency,
        ackDelayMs,
        samples: timings.first.length,
        firstApprovalP95Ms: percentile(timings.first, 0.95),
        cancelToExitP95Ms: percentile(timings.cleanup, 0.95),
        workerRssP95MiB: percentile(timings.worker, 0.95),
        peerRssP95MiB: percentile(timings.peer, 0.95),
      }),
    );
  }
} finally {
  db.close();
  await rm(dir, { recursive: true, force: true });
}

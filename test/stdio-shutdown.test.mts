import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import test from "node:test";

async function launch(t) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-stdio-"));
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { w: dir },
      policies: {
        p: { workspaces: ["w"], backends: ["dsh"], capabilities: ["stream"] },
      },
      backends: {
        dsh: {
          command: process.execPath,
          args: [join(import.meta.dirname, "fixtures/pool-peer.mjs")],
        },
      },
    }),
  );
  const binary =
    process.env.KERNEL_BIN ??
    resolve(import.meta.dirname, "../target/release/agent-kernel");
  const child = spawn(binary, ["server", "--stdio", "--config", config]);
  const exit = once(child, "exit");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      await exit;
    }
    await rm(dir, { recursive: true, force: true });
  });
  const channel = randomUUID();
  const send = (id, method, params) =>
    child.stdin.write(
      JSON.stringify({
        channel,
        frame: { jsonrpc: "2.0", id, method, params },
      }) + "\n",
    );
  const init = (id) =>
    send(id, "kernel.initialize", { versions: [1], requiredFeatures: [] });
  return { child, exit, send, init };
}

test(
  "SIGTERM reaps the engine even with stdin open and a missing ACK",
  {
    timeout: 10000,
    skip: process.platform !== "linux",
  },
  async (t) => {
    const { child, exit, send, init } = await launch(t);
    const lines = createInterface({ input: child.stdout });
    init("h:1");
    send("h:2", "run.start", {
      backend: "dsh",
      sessionId: "s",
      executionId: "e",
      epoch: "1",
      runId: "r",
      workspaceRef: "w",
      policyRef: "p",
      input: "hold",
      requiredCapabilities: ["stream"],
    });
    let pid, closed;
    for await (const line of lines) {
      const { frame } = JSON.parse(line);
      if (frame?.params?.type === "runtime.process_bound") {
        pid = frame.params.data.pid;
        child.kill("SIGTERM");
      }
      if (frame?.params?.type === "run.closed") closed = frame.params.data;
    }
    assert.deepEqual(await exit, [0, null]);
    assert.deepEqual(closed, { outcome: "cancelled", cleanup: "confirmed" });
    assert.ok(Number.isInteger(pid) && pid > 0);
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  },
);

test(
  "a full stdout pipe cannot keep the server alive past the write deadline",
  {
    timeout: 12000,
    skip: process.platform !== "linux",
  },
  async (t) => {
    const { child, exit, init } = await launch(t);
    const error = text(child.stderr);
    // The response echoes a valid ID larger than the pipe. Leave stdout unread.
    child.stdout.pause();
    init("h:" + "x".repeat(1_500_000));
    child.stdin.end();
    assert.deepEqual(await exit, [1, null]);
    assert.match(await error, /pool writer stalled/);
  },
);

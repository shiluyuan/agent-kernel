import assert from "node:assert/strict";
import test from "node:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setup, until } from "./support/worker.mjs";

for (const [burst, action] of [
  ["burst-count", "recover"],
  ["burst-bytes", "recover"],
  ["burst-count", "cancel"],
  ["burst-bytes", "timeout"],
]) {
  test(
    "full event window: " + burst + " / " + action,
    { timeout: 45000 },
    async (t) => {
      let delayed = false;
      const { worker, events, run } = await setup(t, {
        custom: true,
        timeoutSeconds: 40,
        async onEvent(event, client) {
          if (event.type !== "message.delta" || delayed) return;
          delayed = true;
          // Hold the first durable commit while the native process produces the full burst.
          await new Promise((done) =>
            setTimeout(done, action === "timeout" ? 18000 : 1000),
          );
          if (action === "cancel") await client.cancel();
        },
      });
      await run(burst, { backend: "bridge-v1", agentRef: "desk" });
      const end = await worker.completion;
      assert.ok(delayed);
      assert.equal(end.data.cleanup, "confirmed");
      assert.equal(
        end.data.outcome,
        { recover: "succeeded", cancel: "cancelled", timeout: "interrupted" }[
          action
        ],
      );
      assert.deepEqual(
        events.map((e) => Number(e.runtimeSequence)),
        events.map((_, i) => i + 1),
      );
      if (action === "timeout")
        assert.equal(end.data.reason, "host acknowledgement window timed out");
      const chunks = events.filter((e) => e.type === "message.delta");
      if (action === "recover") {
        assert.equal(chunks.length, burst === "burst-count" ? 2160 : 160);
        if (burst === "burst-count")
          assert.ok(chunks.every((e, i) => e.data.text === String(i)));
      } else assert.ok(chunks.length < (burst === "burst-count" ? 2160 : 160));
    },
  );
}

test(
  "a full event window can accept a pending approval before the host resumes ACKs",
  { timeout: 45000 },
  async (t) => {
    const { worker, events, run } = await setup(t, {
      custom: true,
      customApproval: true,
      timeoutSeconds: 40,
      async onEvent(event, client) {
        if (event.type === "approval.requested") {
          // The previous event has been acknowledged. Hold this ACK until
          // the normal window (including this request) is actually full.
          // At the exact tail, replay returns a watermark with zero frames.
          const tail = String(BigInt(event.runtimeSequence) + 2048n - 1n);
          const deadline = performance.now() + 10000;
          for (;;) {
            try {
              assert.equal((await client.replay(tail)).through, tail);
              break;
            } catch (error) {
              if (error.kind !== "replay_unavailable" || performance.now() >= deadline)
                throw error;
              await new Promise((done) => setTimeout(done, 25));
            }
          }
          await client.resolveApproval(event.data.requestId, "yes", "decision");
        }
      },
    });
    await run("burst-approval", {
      backend: "bridge-v1",
      agentRef: "desk",
      requiredCapabilities: ["approval"],
    });
    const closed = await worker.completion;
    assert.equal(closed.data.outcome, "succeeded");
    assert.equal(closed.data.cleanup, "confirmed");
    assert.equal(events.filter((e) => e.type === "message.delta").length, 2160);
    const resolution = events.filter((e) => e.type === "approval.resolved");
    assert.equal(resolution.length, 1);
    assert.ok(Number(resolution[0].runtimeSequence) >= 2048);
  },
);

test(
  "bounded close shares its deadline and retains the last durable cursor",
  { timeout: 8000 },
  async (t) => {
    let release, entered, signal, childPid;
    const hit = new Promise((r) => (entered = r)),
      gate = new Promise((r) => (release = r));
    const { worker, run, events } = await setup(t, {
      closeTimeoutMs: 200,
      afterClose: () => {},
      onEvent: async (e, _worker, s) => {
        if (e.type === "runtime.process_bound") {
          signal = s;
          childPid = e.data.pid;
          entered();
          await gate;
        }
      },
    });
    try {
      await run("wait");
      await hit;
      const a = worker.close(),
        b = worker.close();
      const [first, second, completion] = await Promise.allSettled([
        a,
        b,
        worker.completion,
      ]);
      assert.equal(first.status, "rejected");
      const err = first.reason;
      assert.equal(err.name, "KernelCloseTimeoutError");
      assert.equal(err.committedThrough, "1");
      assert.equal(err.acknowledgedThrough, "1");
      assert.equal(err.executionId, "ex");
      assert.equal(err.epoch, "epoch");
      assert.equal(second.reason, err);
      assert.equal(completion.reason, err);
      assert.equal(signal.aborted, true);
      await until(
        () =>
          !existsSync("/proc/" + worker.pid) &&
          !existsSync("/proc/" + childPid),
      );
      release();
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(events.length, 2);
    } finally {
      release();
      await worker.close().catch(() => {});
    }
  },
);
for (const stage of ["runtime.process_bound", "runtime.session_bound"]) {
  test(
    "slow binding interrupts before input at " + stage,
    { timeout: 24000 },
    async (t) => {
      const { worker, run, events, dir } = await setup(t, {
        peerArgs: ["trace-prompt"],
        timeoutSeconds: 22,
        onEvent: async (event) => {
          if (event.type === stage)
            await new Promise((r) => setTimeout(r, 15800));
        },
      });
      await run("wait");
      const end = await worker.completion;
      assert.deepEqual(end.data, {
        outcome: "interrupted",
        cleanup: "confirmed",
        reason: "host acknowledgement timed out: " + stage,
      });
      assert.ok(!events.some((e) => e.type === "run.input_accepted"));
      assert.equal(existsSync(join(dir, "received-prompt")), false);
    },
  );
}

test("close during start waits for the start receipt and commits the cancelled terminal", async (t) => {
  const { worker, run } = await setup(t);
  const start = run("wait");
  const closing = worker.close();
  await start;
  await closing;
  assert.equal((await worker.completion).data.outcome, "cancelled");
});
test("cancelling a delayed native binding never delivers the prompt", async (t) => {
  let release, entered;
  const gate = new Promise((r) => (release = r)),
    hit = new Promise((r) => (entered = r));
  const { worker, run, dir } = await setup(t, {
    peerArgs: ["trace-prompt"],
    onEvent: async (e) => {
      if (e.type === "runtime.session_bound") {
        entered();
        await gate;
      }
    },
  });
  await run("wait");
  await hit;
  try {
    await worker.cancel();
  } finally {
    release();
  }
  assert.equal((await worker.completion).data.outcome, "cancelled");
  assert.equal(existsSync(join(dir, "received-prompt")), false);
});
test("a delayed but durable native binding delivers the prompt", async (t) => {
  const { worker, run, dir } = await setup(t, {
    peerArgs: ["trace-prompt"],
    onEvent: async (e) => {
      if (e.type === "runtime.session_bound")
        await new Promise((r) => setTimeout(r, 40));
    },
  });
  await run("hello");
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(existsSync(join(dir, "received-prompt")), true);
});

import test from "node:test";
import assert from "node:assert/strict";
import { setup, until } from "./support/worker.mjs";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

const callback = { backend: "codex", tools: [{ name: "lookup", transport: "callback" }] };

for (const limit of ["toolTimeoutMs", "workerToolTimeoutMs"]) {
  test(limit + " bounds a stalled tool and ignores late replies", async (t) => {
    const late = Promise.withResolvers();
    const calls = [];
    const { worker, events, run } = await setup(t, {
      [limit]: 100,
      invokeTool(req, signal) {
        calls.push({ req, signal });
        return late.promise;
      },
    });
    await run("callback", callback);
    const end = await worker.completion;
    assert.equal(end.data.outcome, "succeeded");
    assert.equal(calls.length, 1);
    assert.ok(calls[0].signal.aborted);
    assert.deepEqual(JSON.parse(calls[0].req.operationId), ["ex", "epoch", "c1"]);
    assert.equal(events.find(e => e.type === "message.completed").data.text, "false");
    late.reject(new Error("late rejection"));
    await worker.close();
    assert.equal(events.filter(e => e.type === "run.closed").length, 1);
  });
}

test("cancel aborts a pending host callback without waiting for a tool deadline", async (t) => {
  let signal;
  const { worker, run } = await setup(t, {
    invokeTool(_req, s) {
      signal = s;
      return new Promise(() => {});
    },
  });
  await run("callback", callback);
  await until(() => signal);
  assert.equal(signal.aborted, false);
  await worker.cancel();
  assert.ok(signal.aborted);
  assert.equal((await worker.completion).data.outcome, "cancelled");
});

test("exhausted native steering slots recover without resending the unconfirmed inputs", async (t) => {
  const { worker, events, run } = await setup(t, { steerTimeoutMs: 300 });
  await run("hold", { backend: "codex" });
  await until(() => events.some(e => e.type === "run.input_accepted"));
  for (let i = 0; i < 16; i++)
    await worker.steer("turn-A", "remain pending", "id-" + i);
  const receipts = () => events.filter(e => e.type === "input.receipt");
  await until(() => receipts().length === 16);
  assert.ok(receipts().every(e => e.data.state === "unconfirmed"));
  assert.equal(new Set(receipts().map(e => e.data.clientRequestId)).size, 16);
  assert.equal((await worker.steer("turn-A", "remain pending", "id-0")).state, "unconfirmed");
  assert.deepEqual(await worker.steerAndWait("turn-A", "finish", "end"), { state: "accepted" });
  assert.equal((await worker.completion).data.outcome, "succeeded");
  assert.equal(receipts().length, 17);
});

test("invalid callback budgets fail before launch", async (t) => {
  await assert.rejects(createKernelClient({ commitEvent() {}, toolTimeoutMs: 0 }), /toolTimeoutMs/);
  const { run, events } = await setup(t, { workerToolTimeoutMs: 0 });
  await assert.rejects(run("callback", callback), /invalid request timeout/);
  assert.equal(events.length, 0);
});

for (const [kind, result] of [
  ["missing", undefined],
  ["malformed", { status: "done" }],
  ["unserializable", { status: "succeeded", output: 1n }],
  ["oversized", { status: "succeeded", output: "字".repeat(750_000) }],
]) {
  test(kind + " host reply retires the callback with no retry", async (t) => {
    let calls = 0;
    const { worker, events, run } = await setup(t, {
      invokeTool() { calls++; return result; },
    });
    await run("callback", callback);
    assert.equal((await worker.completion).data.outcome, "succeeded");
    assert.equal(calls, 1);
    assert.equal(events.find(e => e.type === "message.completed").data.text, "false");
  });
}

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { createMessages } from "../bridges/sdk-node/dist/dsh/dsh-host.mjs";

function record() {
  const events = [];
  return {
    events, accepted() {}, claude() {},
    event(type, { messageId, text }) {
      events.push([type, messageId, text]);
    },
  };
}

test("DSH pairs by sequence, verifies empty messages and isolates overlapping executions", () => {
  const out = record();
  const a = createMessages(out, true), b = createMessages(out, true);
  const end = (attemptId, seq) => ({
    attemptId, outcome: { kind: "committed", eventType: "assistant/message", seq, raw: "PRIVATE" },
  });
  a.completed(2, "two");
  a.frame({ attemptId: "one", text: "draft" });
  a.frame(end("one", 1));
  b.frame(end("other", 1));
  b.completed(1, "independent");
  b.verify();
  a.frame(end("two", 2));
  a.completed(1, "");
  a.frame(end("two", 2));
  a.completed(2, "two");
  a.verify();
  assert.deepEqual(out.events, [
    ["message.delta", "dsh-one", "draft"],
    ["message.completed", "dsh-other", "independent"],
    ["message.completed", "dsh-two", "two"],
    ["message.completed", "dsh-one", ""],
  ]);
});

test("DSH cannot silently lose a draft, and cancellation rejects late callbacks", () => {
  const out = record();
  const stream = createMessages(out, true);
  stream.frame({ attemptId: "open", text: "draft" });
  assert.throws(() => stream.verify(), /settlement incomplete/);
  const direct = createMessages(out, false);
  direct.completed(0, "answer");
  direct.completed(0, "answer");
  direct.cancel();
  direct.completed(1, "late");
  direct.frame({ attemptId: "late", text: "late" });
  direct.verify();
  assert.deepEqual(out.events, [
    ["message.delta", "dsh-open", "draft"],
    ["message.completed", "dsh-0", "answer"],
  ]);
});

const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@anthropic-ai/claude-agent-sdk")
      return { url: new URL("./fixtures/claude-settlement.mjs", import.meta.url).href, shortCircuit: true };
    return next(specifier, context);
  },
});
const { openRuntime } = await import("../bridges/sdk-node/dist/claude.mjs");
hooks.deregister();
const config = { tools: [], capabilities: ["stream"], claudeProjection: 1 };
const stream = (type, extra) => ({ type: "stream_event", event: { type, ...extra } });
const start = stream("message_start", { message: { id: "m" } });
const delta = stream("content_block_delta", { delta: { type: "text_delta", text: "draft" } });
const stop = stream("message_stop");
const block = (uuid, text) => ({
  type: "assistant", uuid, raw: "PRIVATE",
  message: { id: "m", content: [{ type: "thinking", text: "PRIVATE" }, { type: "text", text }] },
});

test("Claude emits partial text promptly, joins only public blocks and resets after cancellation", async (t) => {
  const runtime = await openRuntime();
  t.after(() => runtime.close());
  const out = record();
  const first = await runtime.acquire(config, {
    ...out,
    async event(...args) {
      out.event(...args);
      await first.cancel();
    },
  });
  await first.run([start, delta, block("a", "late"), stop]);
  first.release();
  const next = await runtime.acquire({ ...config, nativeSessionId: first.sessionId }, out);
  await next.run([
    start, { ...block("x", "PRIVATE"), parent_tool_use_id: "child" },
    stream("content_block_delta", { delta: { type: "thinking_delta", text: "PRIVATE" } }),
    delta, block("a", "good"), block("a", "good"), block("b", "bye"), stop, stop,
  ]);
  next.release();
  assert.deepEqual(out.events, [
    ["message.delta", "m", "draft"],
    ["message.delta", "m", "draft"],
    ["message.completed", "m", "goodbye"],
  ]);
});

test("Claude successful result cannot promote uncommitted text", async (t) => {
  const runtime = await openRuntime();
  t.after(() => runtime.close());
  const out = record();
  const driver = await runtime.acquire(config, out);
  await assert.rejects(driver.run([start, delta, block("a", "secret")]), /settlement incomplete/);
  assert.deepEqual(out.events, [["message.delta", "m", "draft"]]);
});

test("Claude associates a late complete assistant packet after message_stop", async (t) => {
  for (const preview of [[], [delta]]) {
    const runtime = await openRuntime();
    t.after(() => runtime.close());
    const out = record();
    const driver = await runtime.acquire(config, out);
    const result = await driver.run([
      start, ...preview, stop, block("a", "answer"), block("a", "answer"),
    ]);
    assert.equal(result.claudeSubtype, "success");
    assert.deepEqual(out.events, [
      ...preview.map(() => ["message.delta", "m", "draft"]),
      ["message.completed", "m", "answer"],
    ]);
  }
});

test("Claude abort targets its own message, leaving other active text intact", async (t) => {
  const runtime = await openRuntime();
  t.after(() => runtime.close());
  const out = record();
  const driver = await runtime.acquire(config, out);
  const aborted = { ...block("other", "PRIVATE"), aborted: true };
  aborted.message.id = "other";
  await driver.run([start, delta, aborted, block("a", "answer"), stop]);
  assert.deepEqual(out.events, [
    ["message.delta", "m", "draft"],
    ["message.completed", "m", "answer"],
  ]);
});

test("SDK scalar plans ignore unlisted fields, malformed identities and duplicate acceptance", async () => {
  const { settlement } = await import("../bridges/sdk-node/dist/bridge-channel.mjs");
  const { decide } = await import("../bindings/host/dist/rust-policy.mjs");
  const plan = decide("routing", "sdk.claude");
  const seen = [];
  const turn = settlement({
    accepted() { seen.push("accepted"); },
    claude(session, type, data) { seen.push([session, type, data]); },
  }, "claude");
  const packet = {
    task_id: "child", is_backgrounded: true,
    get private_payload() { throw Error("unexpected SDK field"); },
    get toJSON() { throw Error("raw packet escaped"); },
  };
  turn.accept();
  turn.accept();
  turn.notice(plan.activity, "s", "task_started", packet);
  turn.notice(plan.activity, "s", "task_started", { task_id: "\ud800" });
  turn.notice(plan.activity, "s", "toString", packet);
  assert.deepEqual(seen, [
    "accepted", ["s", "task_started", { taskId: "child", background: true }],
  ]);
  const result = turn.finish({ subtype: "success", usage: packet }, plan.usage);
  assert.deepEqual(result, { claudeSubtype: "success", isError: false, usage: {} });
});

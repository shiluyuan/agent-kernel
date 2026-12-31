import assert from "node:assert/strict";
import test from "node:test";
import { createPublicSummaryReader } from "../bindings/node/dist/index.mjs";

const source = { executionId: "ex", epoch: "e", sessionId: "s", runId: "r" };
function event(number, text, messageId = "m", type = "reasoning.delta") {
  return {
    ...source,
    eventVersion: 1,
    runtimeSequence: String(number),
    scope: "run",
    type,
    data: { visibility: "public-summary", messageId, text },
  };
}

test("only explicit public summaries of the bound run can produce text", () => {
  const read = createPublicSummaryReader(source);
  for (const invalid of [
    { executionId: "foreign" },
    { epoch: "old" },
    { sessionId: "wrong" },
    { runId: "other" },
    { scope: "session", runId: null },
    { eventVersion: 2 },
    { runtimeSequence: "01" },
    { runtimeSequence: "18446744073709551616" },
  ])
    assert.equal(read({ ...event(1, "secret"), ...invalid }), undefined);
  let n = 1;
  for (const type of [
    "thinking_delta",
    "redacted_thinking",
    "reasoning",
    "message.delta",
    "tool.input.delta",
    "item/reasoning/textDelta",
  ]) {
    assert.equal(read(event(n++, "private", "m", type)), undefined);
  }
  for (const data of [
    null,
    {},
    { messageId: "m", text: "private" },
    { text: "private", visibility: "public-summary" },
    { messageId: "m", text: "private", visibility: "private" },
    { messageId: "m", text: "private", visibility: "public" },
    {
      messageId: "m",
      text: "private",
      visibility: "public-summary",
      thinking: "secret",
    },
    { messageId: "m", text: ["private"], visibility: "public-summary" },
    {
      messageId: "m".repeat(513),
      text: "private",
      visibility: "public-summary",
    },
    { messageId: " ", text: "private", visibility: "public-summary" },
    Object.assign(Object.create({ visibility: "public-summary" }), {
      messageId: "m",
      text: "private",
    }),
  ])
    assert.equal(read({ ...event(n++, "private"), data }), undefined);
  assert.deepEqual(read(event(n, "public")), {
    index: 1,
    text: "public",
    complete: false,
  });
});

test("replay, gaps, repeated real words and interleaving preserve order", () => {
  const read = createPublicSummaryReader(source);
  const b = event(2, "b", "__proto__");
  assert.equal(read(b), undefined);
  assert.deepEqual(read(event(1, "a")), {
    index: 1,
    text: "a",
    complete: false,
  });
  assert.deepEqual(read(b), { index: 2, text: "b", complete: false });
  assert.equal(read(event(1, "stale")), undefined);
  assert.deepEqual(read(event(3, "a")), {
    index: 1,
    text: "aa",
    complete: false,
  });
  assert.deepEqual(read(event(4, "revised", "m", "reasoning.completed")), {
    index: 1,
    text: "revised",
    complete: true,
  });
  assert.equal(read(event(5, "late")), undefined);
  assert.equal(read(event(6, "repeat", "m", "reasoning.completed")), undefined);
  assert.deepEqual(read(event(7, "", "__proto__", "reasoning.completed")), {
    index: 2,
    text: "",
    complete: true,
  });
  assert.equal(read(event(8, "", "m", "run.closed")), undefined);
  assert.equal(read(event(9, "late", "new")), undefined);
});

test("caps entry count and text, preserves split pairs and replaces clipped previews", () => {
  const read = createPublicSummaryReader(source);
  assert.equal(read(event(1, "\ud83d")), undefined);
  assert.equal(read(event(2, "\ude00\u0000\n\u202e")).text, "😀\n");
  const clipped = read(event(3, "a".repeat(1995) + "😀" + "z".repeat(50000)));
  assert(clipped.text.length <= 2000 && clipped.text.endsWith("…"));
  assert(clipped.text.isWellFormed());
  assert.equal(read(event(4, "x")), undefined);
  assert.deepEqual(read(event(5, "new", "m", "reasoning.completed")), {
    index: 1,
    text: "new",
    complete: true,
  });
  for (let i = 2; i <= 8; i++)
    assert.deepEqual(
      read(event(i + 4, "text", String(i), "reasoning.completed")),
      { index: i, text: "text", complete: true },
    );
  assert.equal(read(event(13, "too many", "ninth")), undefined);
});

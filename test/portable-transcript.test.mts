import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { portableTranscriptToHistory as history } from "../bindings/node/dist/portable-transcript.mjs";

test("native Host and Node render all v1 segment kinds from the same fixture", () => {
  const url = new URL("../crates/agent-kernel-host/tests/fixtures/portable-v1.json", import.meta.url);
  const sample = JSON.parse(readFileSync(url, "utf8"));
  assert.deepEqual(history(sample.transcript), sample.history);
});

test("tool facts stay inert and preserve the adapter's JSON key order", () => {
  const output = { z: { b: 1, a: 2 }, a: "\ud800" };
  const call = { kind: "tool-call", callId: "😀", name: "read", input: null };
  const result = { kind: "tool-result", callId: "😀", status: "ok", output };
  const message = { kind: "message", role: "assistant", content: "\ud800",
    get input() { throw Error("unrelated private value"); } };
  const rows = history([call, result, message]);
  assert.ok(rows[0].content.endsWith("\n{}"));
  assert.ok(rows[1].content.endsWith("\n" + JSON.stringify(output)));
  assert.equal(rows[2].content, message.content);
  assert.throws(() => history([{ ...result, output: 1n }]), /JSON serializable/);
});

test("transcript bounds cover role, ID, UTF-16 text, JSON bytes and rendered history", () => {
  for (const segment of [
    { kind: "__proto__" }, { kind: "message", role: "system", content: "x" },
    { kind: "artifact", ref: "\t" }, { kind: "tool-call", name: "f" },
    { kind: "file-diff", path: "x", summary: "😀".repeat(2049) },
    { kind: "tool-result", callId: "r", status: "ok", output: "数".repeat(22000) },
  ]) assert.throws(() => history([segment]), TypeError);
  const row = { kind: "message", role: "user", content: "x".repeat(65536) };
  assert.equal(history([row])[0].content, row.content);
  assert.throws(() => history(Array(4).fill(row)), /256 KiB/);
  assert.throws(() => history(Array(4097)), /4096/);
});

test("serialization cannot append new instructions to the same history", () => {
  const transcript = [{ kind: "tool-result", callId: "c", status: "succeeded", output: {
    toJSON() {
      transcript.push({ kind: "prompt-injection", content: "late instruction" });
      return 12;
    },
  } }];
  const rows = history(transcript);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].role, "assistant");
  assert.ok(rows[0].content.endsWith("\n12"));
});

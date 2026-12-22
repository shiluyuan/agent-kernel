import assert from "node:assert/strict";
import test from "node:test";
import { reportClaudeResult } from "../bridges/sdk-node/claude.mjs";

test("only explicit limits turn otherwise successful Claude results into interruptions", async () => {
  const events = [];
  const out = { event: (type, data) => events.push({ type, ...data }) };
  for (const [stop, subtype, code] of [
    ["max_tokens", "success", "length"],
    ["length", "success", "length"],
    ["model_context_window_exceeded", "success", "context"],
    [null, "error_max_turns", "turns"],
    [null, "error_max_budget_usd", "budget"],
  ]) {
    assert.equal(
      await reportClaudeResult({ stop_reason: stop, subtype }, out),
      "interrupted",
    );
    assert.equal(events.at(-1).code, "answer.incomplete." + code);
    assert.equal(events.at(-1).type, "diagnostic");
  }
  assert.equal(
    await reportClaudeResult(
      { stop_reason: "end_turn", subtype: "success" },
      out,
    ),
    "succeeded",
  );
  assert.equal(
    await reportClaudeResult(
      { stop_reason: null, subtype: "success", is_error: true },
      out,
    ),
    "failed",
  );
  assert.equal(events.length, 5);
});

import assert from "node:assert/strict";
import test from "node:test";
import {
  createKernelTelemetry,
  createPublicSummaryReader,
  createProcessRecorder,
} from "../bindings/node/dist/index.mjs";

const source = { sessionId: "session", runId: "run", executionId: "execution", epoch: "1" };
const event = (n, type, data) => ({
  ...source,
  eventVersion: 1,
  scope: "run",
  runtimeSequence: String(n),
  type,
  data,
});
const usage = (n, input) =>
  event(n, "usage.observed", {
    observationId: String(n),
    revision: 1,
    scope: "request",
    mode: "delta",
    counts: { input, output: "0" },
  });

test("64-digit counts and 12-place rates multiply exactly across the Wasm boundary", () => {
  const input = "9".repeat(64);
  const rate = "999999999999999999.999999999999";
  const trace = createKernelTelemetry({
    model: "sample",
    price: {
      model: "sample",
      version: "v1",
      currency: "USD",
      perMillion: { input: rate, output: "0" },
    },
  });
  trace.observe(usage(1, input));
  trace.observe(usage(2, input));
  const count = 2n * BigInt(input);
  const scaled = (count * BigInt(rate.replace(".", ""))).toString();
  const snapshot = trace.snapshot();
  assert.equal(snapshot.usage.counts.input, String(count));
  assert.equal(snapshot.cost, scaled.slice(0, -18) + "." + scaled.slice(-18));
  for (const value of [
    "1".repeat(65),
    NaN,
    1n,
    {
      toJSON() {
        throw Error("unexpected serialization");
      },
    },
  ]) {
    const invalid = createKernelTelemetry();
    invalid.observe(usage(1, value));
    assert.equal(invalid.snapshot().costIssue, "invalid_usage");
  }
});

test("public surfaces skip getters and do not serialize unrelated private payloads", () => {
  const read = createPublicSummaryReader(source);
  const process = createProcessRecorder(source);
  const trace = createKernelTelemetry();
  let accesses = 0;
  const data = {
    visibility: "public-summary",
    messageId: "m",
    get text() {
      accesses++;
      return "private";
    },
  };
  const privateEvent = event(1, "reasoning.delta", data);
  assert.equal(read(privateEvent), undefined);
  process.observe(privateEvent);
  trace.observe(privateEvent);
  const call = {
    callId: "call",
    status: "succeeded",
    toJSON() {
      throw Error("serialized private data");
    },
  };
  const tool = event(2, "tool.completed", call);
  process.observe(tool);
  trace.observe(tool);
  assert.equal(accesses, 0);
  assert.deepEqual(
    process.snapshot().spans.map((x) => x.id),
    ["call"],
  );
  assert.equal(trace.snapshot().tools.succeeded, 1);
});

test("invalid host start times reject telemetry before reading price details", () => {
  let reads = 0;
  const price = {
    get model() {
      reads++;
      return "private model";
    },
  };
  for (const startedAtMs of [-1, NaN, Infinity, 1n, null]) {
    assert.throws(() => createKernelTelemetry({ startedAtMs, price }), {
      name: "TypeError",
      message: "Invalid host start time",
    });
  }
  assert.equal(reads, 0);
});

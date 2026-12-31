import assert from "node:assert/strict";
import test from "node:test";
import { openGoChat } from "../bindings/host/dist/go-session.mjs";
import {
  classifyProviderFailure as classify,
  createProviderCircuit,
} from "../bindings/node/dist/provider.mjs";
import { providerFailure } from "../bindings/gateway/dist/index.mjs";

const model = "local-fixture";
const event = (value) => "data: " + JSON.stringify(value) + "\r\n\r\n";
const delta = event({ type: "response.output_text.delta", delta: "半段中文" });
const end = event({ type: "response.completed", response: { status: "completed" } });

async function fixture(t, handler, request = {}) {
  const circuit = createProviderCircuit();
  const controller = new AbortController();
  const http = globalThis.fetch;
  const mock = t.mock.method(globalThis, "fetch", async (_, options) =>
    handler(options, controller),
  );
  const route = await openGoChat({
    baseUrl: "https://opencode.ai/inference/go/openai/v1",
    credential: "fixture",
    model,
    sessionId: "room",
    signal: controller.signal,
    circuit,
    classify,
  });
  t.after(() => route.close());
  const response = await http(route.env.DSH_OPENAI_BASE_URL + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + route.env.DSH_OPENAI_API_KEY },
    body: JSON.stringify({ model, stream: true, input: "test", ...request }),
    signal: AbortSignal.timeout(4000),
  });
  const text = await response.text();
  return {
    status: response.status,
    text,
    failure: route.failure(),
    ...circuit.snapshot(),
    calls: mock.mock.callCount(),
  };
}

test("Go forwards split UTF-8 and releases a keepalive response at the first terminal event", async (t) => {
  let cancelled = false,
    payload;
  const result = await fixture(t, ({ body }) => {
    payload = JSON.parse(body);
    return new Response(
      new ReadableStream({
        start(stream) {
          for (const byte of Buffer.from(delta + end)) stream.enqueue(Uint8Array.of(byte));
        },
        cancel() {
          cancelled = true;
        },
      }),
    );
  });
  assert.deepEqual(payload, { model, stream: true, input: "test", tools: [] });
  assert.match(result.text, /半段中文/);
  assert.match(result.text, /response.completed/);
  assert.equal(result.completed, 1);
  assert.equal(result.inFlight, 0);
  assert.ok(cancelled);
});

for (const [label, wire, failure] of [
  [
    "HTTP 200 with a provider error",
    event({
      type: "response.failed",
      response: { error: { type: "insufficient_quota", message: "PRIVATE" } },
    }),
    "QUOTA",
  ],
  ["unexpected EOF after a delta", delta, "INVALID_REQUEST"],
  [
    "undeclared tool",
    event({
      type: "response.output_item.added",
      item: { type: "function_call", name: "PRIVATE" },
    }) + end,
    "INVALID_REQUEST",
  ],
  ["empty stream", "", "INVALID_REQUEST"],
]) {
  test("Go rejects " + label + " without retrying or exposing diagnostics", async (t) => {
    const result = await fixture(t, () => new Response(wire));
    assert.equal(result.failure, failure);
    assert.equal(result.completed, 0);
    assert.equal(result.failed, 1);
    assert.equal(result.inFlight, 0);
    assert.equal(result.calls, 1);
    assert.doesNotMatch(result.text, /PRIVATE|response\.completed/);
  });
}

test("Go rejects undeclared tools before requesting an upstream ticket", async (t) => {
  const result = await fixture(t, () => new Response(end), { tools: [{ type: "function" }] });
  assert.equal(result.status, 400);
  assert.equal(result.calls, 0);
  assert.equal(result.failed, 0);
});

test("Go cancellation frees the permit without charging success or failure", async (t) => {
  const result = await fixture(t, ({ signal }, controller) => {
    controller.abort();
    signal.throwIfAborted();
  });
  assert.equal(result.calls, 1);
  assert.equal(result.inFlight + result.failed + result.completed, 0);
  assert.equal(result.failure, undefined);
});

test("the Node circuit uses the gateway classifier on bounded hints only", () => {
  for (const [message, code] of [
    ["rate  limit", "RATE_LIMIT"],
    ["insufficient  quota", "QUOTA"],
    ["配额耗尽", "QUOTA"],
  ]) {
    const body = { response: { error: { message } } };
    assert.equal(classify(429, body), code);
    assert.equal(classify(429, body), providerFailure(429, body));
  }
  const body = {
    error: {
      message: "x".repeat(2047) + "🚀insufficient_quota",
      get private() {
        throw Error("private");
      },
    },
  };
  body.error.sensitive = body;
  assert.equal(classify(429, body), "UNCLASSIFIED_LIMIT");
});

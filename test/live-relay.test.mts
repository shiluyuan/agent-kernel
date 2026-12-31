// Offline tests for the paid acceptance guardrails. No vendor endpoint is contacted.
import test from "node:test";
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { privateDir } from "./support/temp-dir.mjs";
import { liveRelay, model as flash } from "./support/go-relay.mjs";
import { liveRuntime, verified } from "./support/live-route.mjs";

const local = globalThis.fetch;
const key = "upstream-fixture";
const baseUrl = "https://gateway.example/v1";
const model = "gpt-5.6-luna";

test("the relay accepts only an explicitly configured HTTPS origin for Luna", async () => {
  for (const baseUrl of [undefined, "http://gateway.example", "https://user@gateway.example",
    "https://gateway.example/v1?key=x", "https://gateway.example/path", "https://gateway.example/#x"]) {
    await assert.rejects(liveRelay({ baseUrl, key, backend: "codex", model, receipts: [] }), /KERNEL_LUNA_BASE_URL/);
  }
  for (const baseUrl of ["https://gateway.example", "https://gateway.example/v1/"]) {
    const relay = await liveRelay({ baseUrl, key, backend: "codex", model, receipts: [] });
    await relay.close();
  }
});

test("metered relay refuses redirects, wrong routes and over-budget dispatch", async (t) => {
  const receipts = [];
  const backend = "dsh";
  await assert.rejects(liveRelay({ baseUrl, key, backend, model: "other", receipts }));
  await assert.rejects(liveRelay({ baseUrl, key, backend, model, receipts, limit: 15 }));
  const upstream = t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://invalid.example" },
      }),
  );
  const relay = await liveRelay({ baseUrl, key, backend, model, receipts, limit: 3 });
  t.after(() => relay.close());
  const send = (data, path = "/v1/responses", token = relay.token) =>
    local(relay.origin + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify(data),
    });
  const ok = { model, stream: true };
  assert.equal((await send(ok, "/v1/responses", key)).status, 403);
  assert.equal((await send(ok, "/v1/messages")).status, 403);
  assert.equal((await send({ ...ok, model: flash })).status, 400);
  assert.equal((await send({ ...ok, stream: false })).status, 400);
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal((await send(ok)).status, 302);
  assert.equal((await send(ok)).status, 429);
  assert.equal(upstream.mock.callCount(), 1);
  const [url, options] = upstream.mock.calls[0].arguments;
  assert.equal(url, baseUrl + "/responses");
  assert.equal(options.redirect, "error");
  assert.equal(options.headers.Authorization, "Bearer " + key);
  assert.equal(verified(receipts, model), false);
  assert.equal(JSON.stringify(receipts).includes(key), false);
});

test("Luna accepts only complete, metered responses with the requested model", async (t) => {
  const receipts = [];
  const wire = Buffer.from(
    "data: " +
      JSON.stringify({
        type: "response.completed",
        response: {
          model,
          usage: { input_tokens: 6, output_tokens: 3 },
          output: "private fixture 内容",
        },
      }) +
      "\r\n\r\n",
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            for (const byte of wire) c.enqueue(Uint8Array.of(byte));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const relay = await liveRelay({ baseUrl, key, backend: "claude", model, receipts });
  t.after(() => relay.close());
  const response = await local(relay.origin + "/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + relay.token },
    body: JSON.stringify({ model, stream: true }),
  });
  assert.equal(await response.text(), wire.toString());
  assert.equal(verified(receipts, model), true);
  assert.equal(verified(receipts, flash), false);
  for (const field of ["metered", "stream", "completed"])
    assert.equal(verified([{ ...receipts[0], [field]: false }], model), false);
  assert.equal(JSON.stringify(receipts).includes("private fixture"), false);
});

test("missing Claude conversion runtime stops before sending any request", async (t) => {
  const root = await privateDir("ak-adapter-");
  const prior = process.env.KERNEL_LITELLM_PYTHON;
  t.after(async () => {
    if (prior === undefined) delete process.env.KERNEL_LITELLM_PYTHON;
    else process.env.KERNEL_LITELLM_PYTHON = prior;
    await rm(root, { recursive: true, force: true });
  });
  process.env.KERNEL_LITELLM_PYTHON = root + "/missing";
  const receipts = [];
  await assert.rejects(liveRuntime(root, "claude", { baseUrl, key, model }, receipts));
  assert.deepEqual(receipts, []);
});

test("stream timing counts only visible text and receives no payload", async (t) => {
  const calls = [];
  const frames = [
    { type: "response.reasoning_text.delta", delta: "private" },
    { type: "response.output_text.delta", delta: "" },
    { type: "response.output_text.delta", delta: "one" },
    {
      type: "content_block_delta",
      delta: { type: "input_json_delta", partial_json: "private" },
    },
    { type: "content_block_delta", delta: { type: "text_delta", text: "two" } },
  ];
  const wire = frames
    .map((e) => "data: " + JSON.stringify(e) + "\n\n")
    .join("");
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(wire, { headers: { "content-type": "text/event-stream" } }),
  );
  const receipts = [];
  const relay = await liveRelay({
    baseUrl,
    key,
    backend: "codex",
    model,
    receipts,
    inspect:
      () =>
      (...args) =>
        calls.push(args),
  });
  t.after(() => relay.close());
  const response = await local(relay.origin + "/v1/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + relay.token },
    body: JSON.stringify({ model, stream: true }),
  });
  assert.equal(await response.text(), wire);
  assert.deepEqual(calls, [[], []]);
  assert.equal(verified(receipts, model), false);
  assert.equal(JSON.stringify(receipts).includes("private"), false);
});

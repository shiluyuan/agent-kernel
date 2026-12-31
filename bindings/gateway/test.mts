import assert from "node:assert/strict";
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
// Use the same package exports as a host application.
import {
  capabilities,
  createGateway,
  frame,
  messageThinking,
  responseTokens,
  transport,
  workerMessages,
} from "@shiluyuan/agent-kernel-gateway";
import { adaptive, budget, levels } from "@shiluyuan/agent-kernel-gateway/levels";

const route = { protocol: "chat-completions", model: "fixture", maxTokens: 4096, effort: "high" };
const body = { model: route.model, stream: true, input: "query", max_output_tokens: 8192 };
const tools = [{ type: "function", name: "lookup", parameters: { type: "object" } }];
const data = (event) => "data: " + JSON.stringify(event) + "\r\n\r\n";
const chunk = (delta, finish_reason) =>
  data({ model: "reported", choices: [{ delta, finish_reason }] });
const done = frame(null);

test("public exports match the packaged Rust module without host imports", () => {
  const entry = import.meta.resolve("@shiluyuan/agent-kernel-gateway");
  const wasm = new WebAssembly.Module(readFileSync(new URL("gateway.wasm", entry)));
  assert.deepEqual(WebAssembly.Module.imports(wasm), []);
  assert.deepEqual(capabilities(), { levels, adaptive, budget });
  assert.ok([levels, adaptive, budget].every(Object.isFrozen));
  assert.equal(transport(route.protocol, "https://api.openai.com").path, "chat/completions");
  assert.equal(transport("messages", "https://api.anthropic.com").auth, "x-api-key");
});

test("an external application can load the declared runtime files alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "kernel-consumer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const manifest = JSON.parse(readFileSync(new URL("package.json", import.meta.url), "utf8"));
  const install = join(root, "node_modules", manifest.name);
  mkdirSync(install, { recursive: true });
  for (const name of ["package.json", ...manifest.files]) {
    const source = new URL(name + (name === "dist" ? "/" : ""), import.meta.url);
    const destination = join(install, name);
    if (name === "dist") cpSync(source, destination, { recursive: true });
    else if (name === "package.json" || /\.(mjs|wasm|d\.ts)$/.test(name))
      copyFileSync(source, destination);
  }
  const entry = join(root, "app.mjs");
  writeFileSync(
    entry,
    `export * from "@shiluyuan/agent-kernel-gateway";
    export * from "@shiluyuan/agent-kernel-gateway/levels";`,
  );
  const host = await import(pathToFileURL(entry).href);
  assert.deepEqual(host.capabilities().levels, host.levels);
  const exchange = host.createGateway(route).prepare(body);
  assert.equal(exchange.feed(chunk({ content: "ok" }, "stop") + done).completed, true);
});

test("the host pins model, effort, output budget and permitted tools", () => {
  assert.throws(() => createGateway({ ...route, effort: "unlimited" }));
  assert.throws(() => createGateway({ ...route, apiKey: "fixture-only" }));
  const gateway = createGateway({ ...route, protocol: "responses" });
  assert.throws(() => gateway.prepare({ ...body, model: "other" }));
  assert.throws(() => gateway.prepare({ ...body, stream: false }));
  const injected = { type: "function", name: "shell" };
  const request = { ...body, tools: [injected], reasoning: { effort: "none" } };
  const exchange = gateway.prepare(request, tools);
  assert.equal(exchange.payload.max_output_tokens, route.maxTokens);
  assert.equal(exchange.payload.reasoning.effort, route.effort);
  assert.deepEqual(exchange.payload.tools, tools);
  const item = { type: "function_call", id: "call", name: "shell" };
  const result = exchange.feed(data({ type: "response.output_item.added", item }));
  assert.equal(result.failure, "INVALID_REQUEST");
  assert.deepEqual(result.events, []);
});

test("one-byte UTF-8 and CRLF fragments deliver text before the terminal receipt", () => {
  const stream = createGateway(route).prepare(body);
  assert.equal(stream.payload.max_tokens, route.maxTokens);
  assert.equal(stream.payload.reasoning_effort, route.effort);
  const events = [];
  for (const byte of Buffer.from(chunk({ content: "结果🐋" }))) {
    const batch = stream.feed(Uint8Array.of(byte));
    assert.equal(batch.terminal, false);
    events.push(...batch.events);
  }
  assert.equal(events.at(-1).delta, "结果🐋");
  const usage = { prompt_tokens: 10, completion_tokens: 4, prompt_cache_hit_tokens: 3 };
  const final = stream.feed(chunk({ content: "完" }, "stop") + data({ choices: [], usage }) + done);
  assert.ok(final.completed && final.terminal);
  assert.equal(final.events.at(-1).response.output[0].content[0].text, "结果🐋完");
  assert.deepEqual(final.receipt.usage, {
    inputTokens: 7,
    cacheReadTokens: 3,
    outputTokens: 4,
    totalTokens: 14,
  });
  assert.throws(() => stream.finish(), /Closed/);
});

test("malformed UTF-8 and incomplete tools terminate without releasing calls", () => {
  for (const bad of [
    Uint8Array.of(0xff),
    chunk(
      { tool_calls: [{ id: "call", function: { name: "lookup", arguments: "{" } }] },
      "tool_calls",
    ) + done,
  ]) {
    const batch = createGateway(route).prepare(body, tools).feed(bad);
    assert.equal(batch.failure, "INVALID_REQUEST");
    assert.ok(batch.terminal && !batch.completed);
    assert.deepEqual(batch.events, []);
    assert.equal(batch.tool, null);
  }
});

test("cancellation discards pending data and stale readers cannot cancel a new exchange", () => {
  const gateway = createGateway(route);
  const draft = gateway.prepare(body);
  draft.feed(chunk({ content: "discarded" }) + "data: {");
  assert.throws(() => gateway.prepare(body), /in progress/);
  draft.cancel();
  const current = gateway.prepare(body);
  draft.cancel();
  assert.throws(() => draft.feed(done), /Closed/);
  current.feed(chunk({ content: "kept" }, "stop"));
  const final = current.finish();
  assert.equal(final.events.at(-1).response.output[0].content[0].text, "kept");
});

test("Chat validates split calls before publishing and isolates private history by session", () => {
  const gateway = createGateway(route);
  const stream = gateway.prepare(body, tools);
  const id = "functions.lookup:0";
  const first = { id, function: { name: "look", arguments: '{"x":' } };
  const partial = stream.feed(chunk({ reasoning_content: "private", tool_calls: [first] }));
  assert.deepEqual(
    partial.events.map((e) => e.type),
    ["response.created"],
  );
  const last = { function: { name: "up", arguments: "1}" } };
  const result = stream.feed(chunk({ tool_calls: [last] }, "tool_calls") + done);
  assert.doesNotMatch(JSON.stringify([partial, result]), /private|functions\.lookup/);
  const response = result.events.at(-1).response;
  const [call] = response.output;
  assert.match(call.call_id, /^call_[\w-]{1,59}$/);
  assert.equal(call.arguments, '{"x":1}');
  const input = [{ type: "function_call_output", call_id: call.call_id, output: "answer" }];
  const next = { ...body, previous_response_id: response.id, input };
  assert.throws(() => createGateway(route).prepare(next, tools));
  const replay = gateway.prepare(next, tools);
  const [, assistant, tool] = replay.payload.messages;
  assert.equal(assistant.reasoning_content, "private");
  assert.equal(assistant.tool_calls[0].id, id);
  assert.equal(tool.tool_call_id, id);
  replay.cancel();
});

test("provider errors preserve usage but never expose diagnostics", () => {
  const stream = createGateway(route).prepare(body);
  const error = { code: "insufficient_quota", message: "private" };
  const usage = { prompt_tokens: 10, completion_tokens: 4 };
  const batch = stream.feed(data({ error, usage }));
  assert.equal(batch.failure, "QUOTA");
  assert.ok(batch.terminal && !batch.completed);
  assert.equal(batch.receipt.usage.totalTokens, 14);
  assert.deepEqual(batch.events, []);
  assert.doesNotMatch(JSON.stringify(batch), /private|insufficient_quota/);
});

test("non-finite token counts cannot become missing cache details at the JSON boundary", () => {
  const usage = { input_tokens: 5, output_tokens: 2 };
  const cached = (cached_tokens) =>
    responseTokens({ usage: { ...usage, input_tokens_details: { cached_tokens } } });
  assert.deepEqual(cached(undefined), { inputTokens: 5, outputTokens: 2 });
  assert.deepEqual(cached(0), { inputTokens: 5, outputTokens: 2, cacheReadTokens: 0 });
  for (const value of [NaN, Infinity, -Infinity, -1, 6, 1.5])
    assert.equal(cached(value), undefined);
  assert.equal(responseTokens({ usage: { ...usage, input_tokens: NaN } }), undefined);
});

test("Messages applies host thinking settings and publishes tools only at message_stop", () => {
  const gateway = createGateway({ ...route, protocol: "messages", thinkingMode: "budget" });
  const messages = [{ role: "user", content: "query" }];
  const request = {
    model: route.model,
    stream: true,
    messages,
    max_tokens: 8192,
    system: "worker",
  };
  const stream = gateway.prepare(request, [{ name: "lookup" }], "host");
  assert.equal(stream.payload.system, "host");
  assert.deepEqual(stream.payload.thinking, { type: "enabled", budget_tokens: 3072 });
  assert.deepEqual(messageThinking("adaptive", "none", 4096), { thinking: { type: "disabled" } });
  const message = {
    id: "msg",
    model: route.model,
    role: "assistant",
    content: [],
    usage: { input_tokens: 6 },
  };
  const content_block = { type: "tool_use", id: "call", name: "lookup", input: {} };
  const partial_json = '{"key":"查询"}';
  const delta = { type: "input_json_delta", partial_json };
  const wire = [
    { type: "message_start", message },
    { type: "content_block_start", index: 0, content_block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 2 } },
  ]
    .map(data)
    .join("");
  const pending = stream.feed(wire);
  assert.equal(pending.tool, null);
  assert.deepEqual(pending.outputBytes, [["tool", Buffer.byteLength(partial_json)]]);
  const final = stream.feed(data({ type: "message_stop" }));
  assert.deepEqual(final.tool, { ...content_block, input: { key: "查询" } });
  assert.deepEqual(final.receipt.usage, { inputTokens: 6, outputTokens: 2 });
});

test("worker transcripts require a final user prompt before host injections", () => {
  const system = { role: "system", content: "private" };
  const assistant = { role: "assistant", content: "a" };
  const user = { role: "user", content: "q" };
  for (const input of [
    [system],
    [assistant],
    [user, assistant],
    [{ ...user, content: [{ type: "tool_result" }] }],
  ])
    assert.throws(() => workerMessages(input));
  assert.deepEqual(workerMessages([system, assistant, user, system]), [assistant, user]);
});

test("a rejected oversized chunk releases the decoder", () => {
  const gateway = createGateway(route);
  const reader = gateway.prepare(body);
  assert.throws(() => reader.feed(new Uint8Array(16 * 1024 * 1024 + 1)));
  gateway.prepare(body).cancel();
});

test("output metrics count public UTF-8 content only, across protocol adapters", () => {
  const chat = createGateway(route).prepare(body);
  const pending = chat.feed(chunk({ reasoning_content: "private", content: "中🧪" }));
  assert.deepEqual(pending.outputBytes, [["text", 7]]);
  chat.cancel();
  const stream = createGateway({ ...route, protocol: "responses" }).prepare(body, tools);
  const events = [
    { type: "response.reasoning_summary_text.delta", delta: "private" },
    {
      type: "response.output_item.added",
      item: { type: "function_call", name: "lookup", id: "fc" },
    },
    { type: "response.function_call_arguments.delta", item_id: "fc", delta: "{}" },
    { type: "response.function_call_arguments.done", item_id: "fc", arguments: "{}" },
    { type: "response.output_text.delta", delta: "中" },
  ];
  assert.deepEqual(stream.feed(events.map(data).join("")).outputBytes, [
    ["tool", 2],
    ["text", 3],
  ]);
  stream.cancel();
});

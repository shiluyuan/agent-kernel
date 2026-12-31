import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";
import { createGateway } from "../bindings/gateway/dist/index.mjs";

const binary =
  process.env.KERNEL_BIN ?? resolve(import.meta.dirname, "../target/release/agent-kernel");
const model = "fixture";
const text = "结果🐋";
const data = (event) => "data: " + JSON.stringify(event) + "\r\n\r\n";
const failure = data({ type: "error", error: { code: "insufficient_quota", message: "private" } });
const query = { model, stream: true, input: "查询", max_output_tokens: 8192 };

const cases = [
  {
    protocol: "responses",
    body: query,
    start: data({ type: "response.output_text.delta", delta: text }),
    end: data({
      type: "response.completed",
      response: {
        id: "r",
        model,
        status: "completed",
        output: [],
        usage: {
          input_tokens: 10,
          output_tokens: 4,
          total_tokens: 14,
          input_tokens_details: { cached_tokens: 3 },
        },
      },
    }),
  },
  {
    protocol: "chat-completions",
    body: query,
    start: data({ model, choices: [{ delta: { role: "assistant", content: text } }] }),
    end:
      data({ choices: [{ delta: {}, finish_reason: "stop" }] }) +
      data({
        choices: [],
        usage: { prompt_tokens: 10, completion_tokens: 4, prompt_cache_hit_tokens: 3 },
      }),
    eof: true,
  },
  {
    protocol: "messages",
    body: { model, stream: true, max_tokens: 8192, messages: [{ role: "user", content: "查询" }] },
    start: [
      {
        type: "message_start",
        message: {
          id: "m",
          model,
          role: "assistant",
          content: [],
          usage: { input_tokens: 7, cache_read_input_tokens: 3 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
    ]
      .map(data)
      .join(""),
    end: [
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 4 } },
      { type: "message_stop" },
    ]
      .map(data)
      .join(""),
  },
];

// Normalize generated IDs across the whole transcript, retaining repeated references.
function normalize(results) {
  const ids = new Map();
  return JSON.parse(
    JSON.stringify(results, (key, value) => {
      if (!["id", "item_id"].includes(key) || typeof value !== "string") return value;
      const match = /^(resp|msg)_[a-f0-9-]{36}(?:-[a-f0-9]+)?$/.exec(value);
      if (!match) return value;
      if (!ids.has(value)) ids.set(value, match[1] + "_" + ids.size);
      return ids.get(value);
    }),
  );
}

function native(commands) {
  const input = commands.map((command) => JSON.stringify(command) + "\n").join("");
  const stdout = execFileSync(binary, ["gateway", "--stdio"], {
    input,
    encoding: "utf8",
    timeout: 10000,
  });
  const replies = stdout
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(replies.length, commands.length);
  return replies.map((reply) => {
    assert.equal(reply.ok, true, reply.error);
    return reply.result;
  });
}

for (const { protocol, body, start, end, eof } of cases) {
  test(protocol + " matches across native stdio and Wasm, including split UTF-8 and errors", () => {
    const route = { protocol, model, maxTokens: 4096, effort: "high" };
    if (protocol === "messages") route.thinkingMode = "budget";
    const prepare = { op: "prepare", body, instructions: "host" };
    const prefix = Buffer.from(start);
    const cut = prefix.indexOf("🐋") + 1;
    const chunks = [prefix.subarray(0, cut), prefix.subarray(cut), Buffer.from(end)];
    const feed = (bytes) => ({ op: "feed", base64: bytes.toString("base64") });
    const actual = native([
      { op: "open", route },
      prepare,
      ...chunks.map(feed),
      ...(eof ? [{ op: "finish" }] : []),
      prepare,
      feed(Buffer.from(failure)),
    ]);

    const gateway = createGateway(route);
    const open = () => gateway.prepare(body, [], prepare.instructions);
    const first = open();
    const batches = chunks.map((bytes) => first.feed(bytes));
    if (eof) batches.push(first.finish());
    const next = open();
    const rejected = next.feed(failure);
    assert.deepEqual(
      normalize(actual),
      normalize([true, first.payload, ...batches, next.payload, rejected]),
    );

    assert.deepEqual(batches[0].outputBytes, []);
    assert.deepEqual(batches[1].outputBytes, [["text", Buffer.byteLength(text)]]);
    assert.ok(batches[1].events.some((e) => e.delta === text || e.delta?.text === text));
    assert.equal(batches[1].terminal, false);
    const final = batches.at(-1);
    assert.ok(final.completed && final.terminal);
    assert.deepEqual(final.receipt.usage, {
      inputTokens: 7,
      cacheReadTokens: 3,
      outputTokens: 4,
      ...(protocol === "messages" ? {} : { totalTokens: 14 }),
    });
    assert.ok(rejected.terminal && !rejected.completed);
    assert.equal(rejected.failure, "QUOTA");
    assert.deepEqual(rejected.events, []);
    assert.doesNotMatch(JSON.stringify(rejected), /private|insufficient_quota/);
  });
}

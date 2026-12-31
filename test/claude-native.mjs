// The worker launches the installed SDK and its native Claude Code binary.
// Only the Messages endpoint and the local MCP server are test fixtures.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import { root, schema } from "./support/extensions.mjs";

const binary = resolve(
  process.env.KERNEL_BIN ?? join(root, "target/release/agent-kernel"),
);
const model = "deepseek-v4.1-flash";
const lookup = "mcp__receipts__lookup";
const timeout = 65000;

async function setup(t, { toolCalls = 0, stall = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-claude-"));
  const trace = join(dir, "calls");
  const home = join(dir, "home");
  // Claude's project storage can map these two distinct paths to the same key.
  const workspaces = {
    one: join(dir, "project-a"),
    two: join(dir, "project_a"),
  };
  await Promise.all(
    [home, ...Object.values(workspaces)].map((path) => mkdir(path)),
  );
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    if (!path.endsWith("/messages")) return res.end("{}");
    let body = "";
    for await (const chunk of req) body += chunk;
    const input = JSON.parse(body);
    requests.push({
      path,
      bearer: req.headers.authorization === "Bearer fake-local-token",
      input,
    });
    const n = requests.length;
    res.writeHead(200, { "content-type": "text/event-stream" });
    function send(type, data = {}) {
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...data }) +
          "\n\n",
      );
    }
    send("message_start", {
      message: {
        id: "msg_" + n,
        type: "message",
        role: "assistant",
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 17, output_tokens: 0 },
      },
    });
    if (n <= toolCalls) {
      send("content_block_start", {
        index: 0,
        content_block: {
          type: "tool_use",
          id: "call_" + n,
          name: lookup,
          input: {},
        },
      });
      send("content_block_delta", {
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: JSON.stringify({ word: "item-" + n }),
        },
      });
      send("content_block_stop", { index: 0 });
    } else {
      for (const [index, text] of ["first-", "second-" + n].entries()) {
        send("content_block_start", {
          index,
          content_block: { type: "text", text: "" },
        });
        send("content_block_delta", {
          index,
          delta: { type: "text_delta", text },
        });
        if (stall && index === 1) return;
        send("content_block_stop", { index });
      }
    }
    send("message_delta", {
      delta: {
        stop_reason: n <= toolCalls ? "tool_use" : "end_turn",
        stop_sequence: null,
      },
      usage: { output_tokens: 5 },
    });
    send("message_stop");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const config = join(dir, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces,
      backends: {
        claude: {
          command: process.execPath,
          args: [join(root, "bridges/sdk-node/dist/bridge.mjs")],
          env: {
            HOME: home,
            TMPDIR: dir,
            PATH: dirname(process.execPath) + ":/usr/bin:/bin",
            ANTHROPIC_BASE_URL:
              "http://127.0.0.1:" + server.address().port + "/gateway",
            ANTHROPIC_AUTH_TOKEN: "fake-local-token",
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
            ENABLE_TOOL_SEARCH: "false",
            NO_PROXY: "127.0.0.1,localhost",
          },
        },
      },
      policies: {
        p: {
          workspaces: ["one", "two"],
          backends: ["claude"],
          capabilities: ["stream", "native-resume", "approval", "mcp", "prompt-injection"],
          tools: {
            lookup: {
              description: "Lookup",
              mcpServer: "receipts",
              inputSchema: schema,
            },
            totals: {
              description: "Totals",
              mcpServer: "receipts",
              inputSchema: schema,
            },
          },
          mcpServers: {
            receipts: {
              type: "stdio",
              command: process.execPath,
              args: [join(root, "test/fixtures/registered-mcp.mjs"), trace],
            },
          },
        },
      },
      timeoutSeconds: 30,
    }),
  );
  let turn = 0;
  async function run(overrides = {}, onEvent) {
    const events = [];
    const client = await createKernelClient({
      binary,
      config,
      env: {},
      async commitEvent(event) {
        events.push(event);
        await onEvent?.(client, event);
      },
    });
    try {
      const id = String(++turn);
      await client.start({
        executionId: "e" + id,
        epoch: id,
        runId: "r" + id,
        sessionId: "s",
        backend: "claude",
        workspaceRef: "one",
        policyRef: "p",
        requiredCapabilities: ["stream", "native-resume"],
        model,
        input: "question-" + id,
        ...(toolCalls ? { tools: [{ name: "lookup", transport: "mcp" }] } : {}),
        ...overrides,
      });
      const end = await client.completion;
      assert.equal(end.data.cleanup, "confirmed");
      const data = (type) =>
        events.filter((e) => e.type === type).map((e) => e.data);
      return {
        end: end.data,
        data,
        nativeSessionId: data("runtime.session_bound")[0]?.nativeSessionId,
      };
    } finally {
      await client.close();
    }
  }
  return { run, requests, trace };
}

test(
  "Claude emits one complete message per stream and resumes the exact transcript",
  { timeout },
  async (t) => {
    const { run, requests } = await setup(t);
    const first = await run();
    assert.equal(first.end.outcome, "succeeded", JSON.stringify(first.end));
    assert.ok(first.nativeSessionId);
    const resumed = await run({ nativeSessionId: first.nativeSessionId });
    assert.equal(resumed.end.outcome, "succeeded", JSON.stringify(resumed.end));
    assert.equal(resumed.nativeSessionId, first.nativeSessionId);
    assert.equal(requests.length, 2);
    for (const [index, turn] of [first, resumed].entries()) {
      const { path, bearer, input } = requests[index];
      assert.equal(path, "/gateway/v1/messages");
      assert.ok(bearer && input.stream);
      assert.equal(input.model, model);
      assert.deepEqual(input.tools ?? [], []);
      const messageId = "msg_" + (index + 1);
      const text = "first-second-" + (index + 1);
      const deltas = turn.data("message.delta");
      assert.equal(deltas.map((d) => d.text).join(""), text);
      assert.ok(deltas.every((d) => d.messageId === messageId));
      assert.deepEqual(turn.data("message.completed"), [
        { messageId, role: "assistant", text },
      ]);
      assert.equal(turn.data("usage.observed").length, 1);
      assert.equal(turn.data("usage.observed")[0].counts.output, "5");
    }
    const history = requests[1].input.messages.filter(
      (m) => m.role !== "system",
    );
    assert.deepEqual(
      history.map((m) => m.role),
      ["user", "assistant", "user"],
    );
    assert.match(JSON.stringify(history[0]), /question-1/);
    assert.equal(
      history[1].content.map((b) => b.text).join(""),
      "first-second-1",
    );
    assert.match(JSON.stringify(history[2]), /question-2/);
  },
);

test(
  "Claude refuses a colliding workspace before binding or sending the prompt",
  { timeout },
  async (t) => {
    const { run, requests } = await setup(t);
    const { nativeSessionId } = await run();
    assert.ok(nativeSessionId);
    const wrong = await run({ nativeSessionId, workspaceRef: "two" });
    assert.equal(wrong.end.outcome, "failed");
    assert.equal(wrong.nativeSessionId, undefined);
    assert.deepEqual(wrong.data("run.input_accepted"), []);
    assert.equal(requests.length, 1);
  },
);

test(
  "Claude authorizes an MCP call once and records a later denial separately",
  { timeout },
  async (t) => {
    const { run, requests, trace } = await setup(t, { toolCalls: 2 });
    const { data, end } = await run({}, async (client, { type, data }) => {
      if (type === "approval.requested")
        await client.resolveApproval(
          data.requestId,
          data.callId === "call_1" ? "allow" : "deny",
        );
    });
    assert.equal(end.outcome, "succeeded", JSON.stringify(end));
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests[0].input.tools.map((v) => v.name),
      [lookup],
    );
    assert.deepEqual(
      data("approval.requested").map((p) => p.callId),
      ["call_1", "call_2"],
    );
    assert.deepEqual(
      data("approval.resolved").map((p) => p.optionId),
      ["allow", "deny"],
    );
    assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), {
      word: "item-1",
    });
    assert.deepEqual(
      data("tool.completed").map((e) => [e.callId, e.status]),
      [
        ["call_1", "succeeded"],
        ["call_2", "denied"],
      ],
    );
    assert.equal(data("usage.observed")[0].counts.output, "15");
  },
);

test(
  "Claude refuses an unselected export of a selected MCP server",
  { timeout },
  async (t) => {
    const { run, trace } = await setup(t, { toolCalls: 1 });
    const { data, end } = await run({
      tools: [{ name: "totals", transport: "mcp" }],
    });
    assert.equal(end.outcome, "succeeded", JSON.stringify(end));
    assert.deepEqual(data("approval.requested"), []);
    assert.equal(data("tool.completed")[0].status, "denied");
    await assert.rejects(readFile(trace), { code: "ENOENT" });
  },
);

test(
  "Claude cancellation retires the pending MCP approval without dispatch",
  { timeout },
  async (t) => {
    const { run, trace } = await setup(t, { toolCalls: 1 });
    const { data, end } = await run({}, async (client, event) => {
      if (event.type === "approval.requested") await client.cancel();
    });
    assert.equal(end.outcome, "cancelled");
    assert.equal(data("approval.requested").length, 1);
    assert.equal(
      data("approval.expired")[0].requestId,
      data("approval.requested")[0].requestId,
    );
    assert.deepEqual(data("approval.resolved"), []);
    await assert.rejects(readFile(trace), { code: "ENOENT" });
  },
);

test(
  "Claude cancellation during a second text block leaves only deltas",
  { timeout },
  async (t) => {
    const { run } = await setup(t, { stall: true });
    const { data, end } = await run({}, async (client, event) => {
      if (event.type === "message.delta" && event.data.text === "second-1")
        await client.cancel();
    });
    assert.equal(end.outcome, "cancelled");
    assert.deepEqual(
      data("message.delta").map((d) => d.text),
      ["first-", "second-1"],
    );
    assert.deepEqual(data("message.completed"), []);
    assert.deepEqual(data("run.native_ended"), []);
  },
);

test("Claude inserts a user constraint after the MCP batch without a new turn", { timeout }, async (t) => {
  const { run, requests } = await setup(t, { toolCalls: 1 });
  const result = await run({}, async (client, { type, data }) => {
    if (type !== "approval.requested") return;
    await client.injectPrompt("include-only-delta-records", "insertion");
    await client.resolveApproval(data.requestId, "allow");
  });
  assert.equal(result.end.outcome, "succeeded", JSON.stringify(result.end));
  assert.equal(requests.length, 2);
  assert.doesNotMatch(JSON.stringify(requests[0].input), /include-only-delta-records/);
  assert.ok(JSON.stringify(requests[1].input).includes("include-only-delta-records"));
  assert.deepEqual(result.data("prompt.injection"), [
    { clientRequestId: "insertion", state: "accepted" },
  ]);
});

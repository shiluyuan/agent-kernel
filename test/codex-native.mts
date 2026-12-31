// Real worker and Codex CLI, local Responses SSE only. No account or model required.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/dist/index.mjs";

assert.ok(
  process.env.KERNEL_CODEX_BIN,
  "Set KERNEL_CODEX_BIN to the installed Codex CLI",
);
const cli = resolve(process.env.KERNEL_CODEX_BIN);
const binary = resolve(
  process.env.KERNEL_BIN ??
    fileURLToPath(new URL("../target/release/agent-kernel", import.meta.url)),
);
const mode = process.argv[2] ?? "callback";
assert.ok(["callback", "allow", "deny"].includes(mode));
const mcp = mode !== "callback";
const model = "kernel-local-check";
const marker = "ref-" + randomUUID();
const receipt = "receipt-" + randomUUID();
const first = "Remember " + marker + " and call lookup with word=peach.";
const second = "Repeat the original reference.";
const draft = "Checking the reference.";
const call = {
  type: "function_call",
  id: "fc_lookup",
  call_id: "call_lookup",
  name: "lookup",
  ...(mcp ? { namespace: "mcp__receipts" } : {}),
  arguments: JSON.stringify({ word: "peach" }),
};

// Emit an intermediate answer before the dynamic tool, then the final text
// after Codex sends the actual host receipt back to the Responses endpoint.
function send(res, index, text) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  let sequence = 0;
  function emit(type, data) {
    const frame = JSON.stringify({
      type,
      sequence_number: sequence++,
      ...data,
    });
    res.write("event: " + type + "\ndata: " + frame + "\n\n");
  }
  const response = {
    id: "resp_" + index,
    object: "response",
    model,
    status: "in_progress",
    output: [],
  };
  emit("response.created", { response });
  const item = {
    id: "msg_" + index,
    type: "message",
    role: "assistant",
    content: [],
    phase: index === 1 ? "partial_answer" : "final_answer",
    status: "in_progress",
  };
  const position = { output_index: 0, content_index: 0, item_id: item.id };
  const part = { type: "output_text", text: "", annotations: [] };
  emit("response.output_item.added", { output_index: 0, item });
  emit("response.content_part.added", { ...position, part });
  for (const delta of [text.slice(0, 4), text.slice(4)])
    emit("response.output_text.delta", { ...position, delta });
  emit("response.output_text.done", { ...position, text });
  part.text = text;
  emit("response.content_part.done", { ...position, part });
  item.status = "completed";
  item.content.push(part);
  emit("response.output_item.done", { output_index: 0, item });
  response.output.push(item);
  if (index === 1) {
    const tool = { ...call, arguments: "", status: "in_progress" };
    const pos = { output_index: 1, item_id: call.id };
    emit("response.output_item.added", { output_index: 1, item: tool });
    emit("response.function_call_arguments.delta", {
      ...pos,
      delta: call.arguments,
    });
    emit("response.function_call_arguments.done", {
      ...pos,
      arguments: call.arguments,
    });
    tool.arguments = call.arguments;
    tool.status = "completed";
    emit("response.output_item.done", { output_index: 1, item: tool });
    response.output.push(tool);
  }
  response.status = "completed";
  response.usage = { input_tokens: 40, output_tokens: 8, total_tokens: 48 };
  emit("response.completed", { response });
  res.end();
}

const token = randomUUID();
let requests = 0,
  failure;
const server = createServer(async (req, res) => {
  if (
    req.method !== "POST" ||
    req.url !== "/v1/responses" ||
    req.headers.authorization !== "Bearer " + token
  ) {
    res.writeHead(404).end();
    return;
  }
  try {
    let raw = "";
    req.setEncoding("utf8");
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, model);
    assert.equal(body.stream, true);
    const messages = (role) =>
      body.input
        .filter((m) => m.role === role)
        .flatMap((m) => m.content.map((c) => c.text));
    const users = messages("user");
    const index = ++requests;
    assert.ok(index <= 3, "unexpected extra model request");
    assert.equal(users.at(-1), index === 3 ? second : first);
    assert.ok(
      users.includes(first),
      "missing original user message in native history",
    );
    if (index === 1) {
      if (mcp) {
        const group = body.tools.find(
          (t) => t.type === "namespace" && t.name === call.namespace,
        );
        assert.deepEqual(
          group?.tools.map((t) => t.name),
          ["lookup"],
        );
      } else
        assert.ok(
          body.tools.some((t) => t.type === "function" && t.name === call.name),
        );
      return send(res, index, draft);
    }
    const result = body.input.find(
      (i) => i.type === "function_call_output" && i.call_id === call.call_id,
    );
    assert.ok(result, "missing dynamic tool output");
    if (mcp)
      assert.equal(
        JSON.stringify(result.output).includes(receipt),
        mode === "allow",
      );
    else
      assert.deepEqual(JSON.parse(result.output), {
        status: "succeeded",
        output: receipt,
      });
    if (index === 3) {
      assert.ok(
        messages("assistant").includes(
          mode === "deny" ? "User declined." : receipt,
        ),
        "missing prior final answer on resume",
      );
      return send(res, index, marker);
    }
    send(res, index, mode === "deny" ? "User declined." : receipt);
  } catch (error) {
    failure ??= error;
    if (!res.headersSent) res.writeHead(400);
    res.end();
  }
});

const root = await mkdtemp(join(tmpdir(), "kernel-codex-native-"));
const cwd = join(root, "workspace");
const config = join(root, "kernel.json");
const env = {
  HOME: join(root, "home"),
  CODEX_HOME: join(root, "codex"),
  TMPDIR: join(root, "tmp"),
  PATH: dirname(process.execPath) + ":/usr/bin:/bin",
  FIXTURE_TOKEN: token,
};
const sessionId = randomUUID();
const calls = [];
async function turn(input, nativeSessionId) {
  const events = [];
  const client = await createKernelClient({
    binary,
    config,
    env,
    async commitEvent(event) {
      events.push(event);
      if (event.type === "approval.requested") {
        assert(
          mcp &&
            event.data.title === "mcp__receipts__lookup" &&
            event.data.callId === call.call_id,
        );
        assert.deepEqual(
          event.data.options.map((o) => o.scope),
          ["once", "once"],
        );
        await client.resolveApproval(event.data.requestId, mode);
      }
    },
    invokeTool: (p) => {
      calls.push([p.callId, p.tool, p.input]);
      return { status: "succeeded", output: receipt };
    },
  });
  try {
    await client.start({
      executionId: randomUUID(),
      epoch: "1",
      sessionId,
      runId: randomUUID(),
      model,
      backend: "codex",
      workspaceRef: "project",
      policyRef: "default",
      tools: [{ name: call.name, transport: mcp ? "mcp" : "callback" }],
      input,
      nativeSessionId,
      requiredCapabilities: [
        "stream",
        ...(mcp ? ["mcp", "approval"] : ["callback-tools"]),
        ...(nativeSessionId ? ["native-resume"] : []),
      ],
    });
    const end = await client.completion;
    if (failure) throw failure;
    assert.equal(end.data.outcome, "succeeded", end.data.reason);
    assert.equal(end.data.cleanup, "confirmed");
    const data = (type) =>
      events.filter((e) => e.type === type).map((e) => e.data);
    const bound = data("runtime.session_bound");
    assert.equal(bound.length, 1);
    assert.ok(bound[0].nativeSessionId);
    const expected = nativeSessionId
      ? [["final_answer", marker]]
      : [
          ["commentary", draft],
          ["final_answer", mode === "deny" ? "User declined." : receipt],
        ];
    const completed = data("message.completed");
    assert.deepEqual(
      completed.map((m) => [m.phase, m.text]),
      expected,
    );
    for (const message of completed) {
      const deltas = data("message.delta").filter(
        (d) => d.messageId === message.messageId,
      );
      assert.ok(
        deltas.length >= 2 && deltas.every((d) => d.phase === message.phase),
      );
      assert.equal(deltas.map((d) => d.text).join(""), message.text);
    }
    assert.deepEqual(
      data("tool.completed").map((t) => [t.callId, t.status]),
      nativeSessionId
        ? []
        : [[call.call_id, mode === "deny" ? "failed" : "succeeded"]],
    );
    assert.equal(
      data("approval.resolved").length,
      mcp && !nativeSessionId ? 1 : 0,
    );
    const usage = data("usage.observed").at(-1);
    assert.equal(usage.scope, "session");
    assert.equal(usage.mode, "cumulative");
    assert.equal(usage.counts.input, String(40 * requests));
    assert.equal(usage.counts.output, String(8 * requests));
    return bound[0].nativeSessionId;
  } finally {
    await client.close();
  }
}

try {
  await Promise.all(
    [cwd, env.HOME, env.CODEX_HOME, env.TMPDIR].map((p) => mkdir(p)),
  );
  const version = execFileSync(cli, ["--version"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 10000,
  }).trim();
  const manifest = new URL(
    "../bridges/codex-cli/package.json",
    import.meta.url,
  );
  const pinned = JSON.parse(await readFile(manifest, "utf8")).dependencies[
    "@openai/codex"
  ];
  assert.equal(
    version,
    "codex-cli " + pinned,
    "Use the CLI pinned in bridges/codex-cli",
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // This fresh, empty test workspace has no project instructions to load.
  await writeFile(
    join(env.CODEX_HOME, "config.toml"),
    [
      'model_provider = "fixture"',
      "project_doc_max_bytes = 0",
      'web_search = "disabled"',
      "check_for_update_on_startup = false",
      "analytics.enabled = false",
      "features.shell_tool = false",
      "features.plugins = false",
      "[model_providers.fixture]",
      'name = "Local Responses"',
      'base_url = "http://127.0.0.1:' + server.address().port + '/v1"',
      'wire_api = "responses"',
      'env_key = "FIXTURE_TOKEN"',
      "supports_websockets = false",
      "request_max_retries = 0",
      "stream_max_retries = 0",
    ].join("\n"),
  );
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: cwd },
      timeoutSeconds: 30,
      backends: {
        codex: {
          command: cli,
          args: ["app-server", "--listen", "stdio://", "--strict-config"],
          env,
        },
      },
      policies: {
        default: {
          backends: ["codex"],
          workspaces: ["project"],
          codexSandbox: "read-only",
          capabilities: [
            "stream",
            "native-resume",
            ...(mcp ? ["mcp", "approval"] : ["callback-tools"]),
          ],
          ...(mcp
            ? {
                mcpServers: {
                  receipts: {
                    type: "stdio",
                    command: process.execPath,
                    args: [
                      join(
                        import.meta.dirname,
                        "fixtures",
                        "registered-mcp.mjs",
                      ),
                      join(root, "calls"),
                    ],
                    env: { KERNEL_TEST_RECEIPT: receipt },
                  },
                },
              }
            : {}),
          tools: {
            lookup: {
              description: "Return a test receipt for a word.",
              ...(mcp ? { mcpServer: "receipts" } : {}),
              inputSchema: {
                type: "object",
                properties: { word: { type: "string" } },
                required: ["word"],
                additionalProperties: false,
              },
            },
          },
        },
      },
    }),
    { mode: 0o600 },
  );
  const id = await turn(first);
  assert.equal(requests, 2);
  assert.equal(await turn(second, id), id);
  assert.equal(requests, 3);
  if (mcp) {
    assert.deepEqual(calls, []);
    const trace = join(root, "calls");
    if (mode === "allow")
      assert.deepEqual(JSON.parse(await readFile(trace, "utf8")), {
        word: "peach",
      });
    else await assert.rejects(readFile(trace), { code: "ENOENT" });
  } else
    assert.deepEqual(calls, [[call.call_id, call.name, { word: "peach" }]]);
  console.log(
    version,
    mode,
    "passed with local Responses, 2 turns, 3 requests, native history, streaming, usage and cleanup",
  );
} finally {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await rm(root, { recursive: true, force: true });
}

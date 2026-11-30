// Exercises the installed vendor SDKs and their actual CLI children against loopback HTTP.
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/index.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";
const root = fileURLToPath(new URL("../", import.meta.url)),
  binary = resolve(
    process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
  );
const expected = "Transport checked.";
async function endpoint(mode) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const responses = path === "/v1/responses";
    if (!responses && !path.endsWith("/messages")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          path.includes("models")
            ? {
                data: [
                  {
                    id: "deepseek-v4-flash",
                    type: "model",
                    display_name: "DeepSeek",
                  },
                ],
              }
            : { input_tokens: 5 },
        ),
      );
      return;
    }
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    const input = JSON.parse(bytes);
    requests.push({
      model: input.model,
      hasImage: [input.messages, input.input].some(
        (rows) =>
          Array.isArray(rows) &&
          rows.some(
            (row) =>
              Array.isArray(row.content) &&
              row.content.some(
                (part) =>
                  part.type === "input_image" ||
                  (part.type === "image" &&
                    part.source?.media_type === "image/png"),
              ),
          ),
      ),
      path,
      usesRouteCredential:
        req.headers.authorization === "Bearer loopback-responses",
      tools: (input.tools ?? []).map((t) => t.name),
      hostInstruction: JSON.stringify(
        input.system ?? input.instructions ?? "",
      ).includes("integration-persona"),
      receivedOutput: JSON.stringify(input.messages ?? []).includes(
        "host-result-41",
      ),
    });
    if (responses)
      return sendTextResponse(res, input.model, expected, requests.length);
    if (mode === "claude-rejected") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "permission_error",
            message: "Provider detail for operators only",
          },
        }),
      );
      return;
    }
    const msg = {
      id: "msg_" + requests.length,
      type: "message",
      role: "assistant",
      model: input.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    };
    if (!input.stream) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ...msg,
          content: [{ type: "text", text: expected }],
          stop_reason: "end_turn",
        }),
      );
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const frames = [
      { type: "message_start", message: msg },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: expected },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 3 },
      },
      { type: "message_stop" },
    ];
    if (
      mode === "dsh-questions" &&
      Array.isArray(input.tools) &&
      input.tools.some((t) => t.name === "ask_user_question") &&
      !JSON.stringify(input.messages).includes("tool_result")
    ) {
      frames[1].content_block = {
        type: "tool_use",
        id: "call_question",
        name: "ask_user_question",
        input: {},
      };
      frames[2].delta = {
        type: "input_json_delta",
        partial_json: JSON.stringify({
          questions: [
            {
              id: "format",
              question: "Choose a format",
              options: [
                { label: "Short", description: "Short form" },
                { label: "Long", description: "Long form" },
              ],
            },
          ],
        }),
      };
      frames[4].delta.stop_reason = "tool_use";
    }
    if (
      mode.startsWith("dsh-host") &&
      !JSON.stringify(input.messages).includes("tool_result")
    ) {
      frames[1].content_block = {
        type: "tool_use",
        id: "native-call-41",
        name: "lookup",
        input: {},
      };
      frames[2].delta = {
        type: "input_json_delta",
        partial_json: JSON.stringify({ word: "hello" }),
      };
      frames[4].delta.stop_reason = "tool_use";
    }
    for (const data of frames)
      res.write(
        "event: " + data.type + "\ndata: " + JSON.stringify(data) + "\n\n",
      );
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    requests,
    stop: () => new Promise((r) => server.close(r)),
  };
}
for (const mode of [
  "dsh",
  "claude",
  "acp-v1",
  "dsh-questions",
  "dsh-responses",
  "dsh-host",
  "dsh-host-denied",
  "claude-rejected",
  "dsh-image",
  "claude-image",
]) {
  const hosted = mode.startsWith("dsh-host");
  const ask = mode === "dsh-questions";
  const responses = mode === "dsh-responses" || mode === "dsh-image";
  const engine = mode.startsWith("dsh")
    ? "dsh"
    : mode.startsWith("claude")
      ? "claude"
      : mode;
  const model = responses
    ? "external-test-model"
    : engine === "dsh"
      ? "deepseek-v4-flash"
      : "claude-sonnet-4-6";
  test(
    mode + " official SDK, real CLI, HTTP model transport and final projection",
    { timeout: 95000 },
    async (t) => {
      const dir = await mkdtemp(join(tmpdir(), "kernel-sdk-"));
      t.after(() => rm(dir, { force: true, recursive: true }));
      const api = await endpoint(mode);
      t.after(api.stop);
      const home = join(dir, "home"),
        dshHome = join(dir, "dsh");
      await mkdir(home);
      await mkdir(dshHome);
      const path = join(dir, "config.json");
      const acp = engine === "acp-v1";
      const program = {
        command: process.execPath,
        args: acp
          ? [
              join(
                root,
                "bridges/sdk-node/node_modules/@deepseek-ai/dsh/lib/bin.js",
              ),
              "--profile",
              "acp",
            ]
          : [join(root, "bridges/sdk-node/bridge.mjs")],
        env: {
          HOME: home,
          DSH_HOME: dshHome,
          PATH: dirname(process.execPath) + ":/usr/bin:/bin",
          ...(responses
            ? {
                DSH_OPENAI_BASE_URL: api.url + "/v1",
                DSH_OPENAI_API_KEY: "loopback-responses",
              }
            : {
                DSH_BASE_URL: api.url,
                DEEPSEEK_BASE_URL: api.url,
                DEEPSEEK_API_KEY: "loopback-fixture",
              }),
          ANTHROPIC_BASE_URL: api.url,
          ANTHROPIC_API_KEY: "loopback-fixture",
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
          NO_PROXY: "127.0.0.1,localhost",
        },
      };
      await writeFile(
        path,
        JSON.stringify({
          workspaces: { test: dir },
          policies: {
            p: {
              backends: [engine],
              workspaces: ["test"],
              acpAgents: ["harness"],
              ...(hosted
                ? {
                    tools: {
                      lookup: {
                        description: "look up a word",
                        inputSchema: {
                          type: "object",
                          properties: { word: { type: "string" } },
                          required: ["word"],
                          additionalProperties: false,
                        },
                      },
                    },
                  }
                : {}),
              capabilities: hosted
                ? ["native-resume", "system-prompt", "stream", "callback-tools"]
                : ask
                  ? ["native-resume", "interaction"]
                  : [
                      "native-resume",
                      "stream",
                      ...(mode.endsWith("-image") ? ["image-input"] : []),
                    ],
            },
          },
          acpAgents: { harness: program },
          backends: { [engine]: program },
          timeoutSeconds: 65,
        }),
      );
      const events = [],
        calls = [];
      const client = await createKernelClient({
        binary,
        config: path,
        invokeTool(p) {
          calls.push(p);
          return mode === "dsh-host-denied"
            ? { status: "denied", error: "Denied" }
            : { status: "succeeded", output: "host-result-41" };
        },
        commitEvent: async (e) => {
          events.push(e);
          if (e.type === "interaction.requested")
            await client.answer(e.data.requestId, { format: "Short" });
        },
      });
      t.after(() => client.close());
      await client.start({
        executionId: "em",
        epoch: "1",
        sessionId: "s",
        runId: "r",
        backend: engine,
        workspaceRef: "test",
        policyRef: "p",
        input: "Say transport checked.",
        ...(mode.endsWith("-image")
          ? {
              attachments: [
                {
                  kind: "image",
                  mediaType: "image/png",
                  data: "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNkYPjPQApgIkn1qIZRDUNKAwA+MAEfWiW9ygAAAABJRU5ErkJggg==",
                },
              ],
            }
          : {}),
        ...(hosted
          ? {
              systemPrompt: "integration-persona",
              tools: [{ name: "lookup", transport: "callback" }],
            }
          : {}),
        requiredCapabilities: hosted
          ? ["callback-tools", "system-prompt", "stream"]
          : [],
        agentRef: acp ? "harness" : undefined,
        model: acp ? undefined : model,
      });
      const end = await client.completion;
      if (mode === "claude-rejected") {
        assert.ok(api.requests.length > 0);
        assert.equal(end.data.outcome, "failed");
        assert.equal(end.data.cleanup, "confirmed");
        assert.ok(
          events.some(
            (e) =>
              e.type === "diagnostic" &&
              e.data.code === "claude.authentication_failed",
          ),
        );
        assert.ok(
          !events.some(
            (e) => e.type === "message.completed" || e.type === "message.delta",
          ),
        );
        assert.ok(
          !JSON.stringify(events).includes(
            "Provider detail for operators only",
          ),
        );
        return;
      }
      assert.equal(
        end.data.outcome,
        "succeeded",
        JSON.stringify({
          end: end.data,
          requests: api.requests,
          events: events.map((e) => [
            e.type,
            e.type === "message.completed" ? e.data.text.slice(0, 160) : null,
          ]),
        }),
      );
      if (mode.endsWith("-image"))
        assert.ok(
          api.requests.some((q) => q.hasImage),
          "provider received an image block",
        );
      if (hosted) {
        assert.equal(calls.length, 1);
        assert.deepEqual(calls[0].input, { word: "hello" });
        assert.equal(calls[0].callId, "native-call-41");
        assert.deepEqual(JSON.parse(calls[0].operationId), [
          "em",
          "1",
          "native-call-41",
        ]);
        assert.ok(
          api.requests.some(
            (r) => r.hostInstruction && r.tools.includes("lookup"),
          ),
        );
        assert.ok(
          events.some(
            (e) =>
              e.type === "tool.completed" &&
              e.data.status ===
                (mode.endsWith("denied") ? "denied" : "succeeded"),
          ),
        );
        if (mode === "dsh-host")
          assert.ok(api.requests.some((r) => r.receivedOutput));
      }
      if (hosted || responses || mode === "dsh") {
        const final = events.find((e) => e.type === "message.completed");
        const deltas = events.filter(
          (e) =>
            e.type === "message.delta" &&
            e.data.messageId === final?.data.messageId,
        );
        assert.equal(deltas.map((e) => e.data.text).join(""), expected);
        assert.ok(events.indexOf(deltas[0]) < events.indexOf(final));
      }
      if (ask) assert.ok(events.some((e) => e.type === "interaction.answered"));
      assert.equal(end.data.cleanup, "confirmed");
      assert.ok(api.requests.length > 0);
      assert.ok(
        events.some(
          (e) => e.type === "message.completed" && e.data.text === expected,
        ),
      );
      assert.equal(
        events.filter((e) => e.type === "runtime.session_bound").length,
        1,
      );
      if (!acp && !ask) {
        await client.close();
        const resumed = [];
        const next = await createKernelClient({
          binary,
          config: path,
          invokeTool(p) {
            calls.push(p);
            return mode === "dsh-host-denied"
              ? { status: "denied", error: "Denied" }
              : { status: "succeeded", output: "host-result-41" };
          },
          commitEvent: (e) => resumed.push(e),
        });
        try {
          const id = events.find((e) => e.type === "runtime.session_bound").data
            .nativeSessionId;
          await next.start({
            executionId: "resume",
            epoch: "2",
            sessionId: "s",
            runId: "r2",
            backend: engine,
            workspaceRef: "test",
            policyRef: "p",
            input: "Check transport again.",
            requiredCapabilities: ["native-resume"],
            nativeSessionId: id,
            model,
          });
          const end = await next.completion;
          assert.equal(end.data.outcome, "succeeded", String(end.data.reason));
          assert.equal(
            resumed.find((e) => e.type === "runtime.session_bound").data
              .nativeSessionId,
            id,
          );
          assert.ok(
            resumed.some(
              (e) => e.type === "message.completed" && e.data.text === expected,
            ),
          );
        } finally {
          await next.close();
        }
      }
      if (responses) {
        assert.ok(api.requests.length >= 2);
        assert.ok(
          api.requests.every(
            (r) =>
              r.path === "/v1/responses" &&
              r.model === model &&
              r.usesRouteCredential,
          ),
        );
      }
      if (!acp)
        assert.ok(
          !api.requests.some((r) =>
            r.tools.some((name) =>
              [
                "bash",
                "read",
                "write",
                "edit",
                "powershell",
                "str_replace_editor",
                "Bash",
                "Read",
                "Edit",
                "Write",
              ].includes(name),
            ),
          ),
        );
    },
  );
}

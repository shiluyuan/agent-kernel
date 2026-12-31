// Explicit Linux acceptance: KERNEL_BIN=... KERNEL_CODEX_BIN=... node --test target/ts-runtime/test/native-cancellation.mjs
// Real workers and native runtimes. Only the two streaming model APIs are fixtures.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const binary = resolve(process.env.KERNEL_BIN ?? join(root, "target/release/agent-kernel"));
const model = "deepseek-v4.1-flash";
const input = "Wait for cancellation.";

// Keep the socket and the native turn open after the first visible text.
function streamPrefix(res, backend) {
  const text = "partial-" + backend;
  if (backend !== "claude") {
    const tail = [];
    let paused = false;
    sendTextResponse(
      {
        writeHead: (...args) => res.writeHead(...args),
        write(frame) {
          if (paused) tail.push(frame);
          else res.write(frame);
          if (frame.startsWith("event: response.output_text.delta\n")) paused = true;
        },
        end() {},
      },
      model,
      text,
      backend,
    );
    return tail.join("");
  }
  res.writeHead(200, { "content-type": "text/event-stream" });
  const message = {
    id: "msg_claude",
    type: "message",
    role: "assistant",
    model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 0 },
  };
  const encode = (frame) => "event: " + frame.type + "\ndata: " + JSON.stringify(frame) + "\n\n";
  for (const frame of [
    { type: "message_start", message },
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
  ])
    res.write(encode(frame));
  return [
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    },
    { type: "message_stop" },
  ]
    .map(encode)
    .join("");
}

async function prepare(dir, origin, run) {
  const { backend, token, events } = run;
  const home = join(dir, backend),
    cwd = join(home, "workspace");
  await mkdir(cwd, { recursive: true });
  const env = {
    HOME: home,
    TMPDIR: home,
    PATH: dirname(process.execPath) + ":/usr/bin:/bin",
    NO_PROXY: "127.0.0.1,localhost",
  };
  const program = {
    command: process.execPath,
    args: [join(root, "bridges/sdk-node/dist/bridge.mjs")],
    env,
  };
  if (backend === "codex") {
    program.command = resolve(process.env.KERNEL_CODEX_BIN);
    program.args = ["app-server", "--listen", "stdio://"];
    Object.assign(env, { CODEX_HOME: home, RUN_TOKEN: token });
    await writeFile(
      join(home, "config.toml"),
      [
        'model="' + model + '"',
        'model_provider="fixture"',
        'web_search="disabled"',
        "project_doc_max_bytes=0",
        "check_for_update_on_startup=false",
        "[analytics]",
        "enabled=false",
        "[features]",
        "shell_tool=false",
        "plugins=false",
        "[model_providers.fixture]",
        'name="Loopback"',
        'base_url="' + origin + '/v1"',
        'wire_api="responses"',
        'env_key="RUN_TOKEN"',
        "supports_websockets=false",
        "request_max_retries=0",
        "stream_max_retries=0",
      ].join("\n"),
    );
  } else if (backend === "claude") {
    Object.assign(env, {
      ANTHROPIC_BASE_URL: origin,
      ANTHROPIC_AUTH_TOKEN: token,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      ENABLE_TOOL_SEARCH: "false",
    });
  } else {
    Object.assign(env, {
      DSH_HOME: join(home, "dsh"),
      DSH_OPENAI_BASE_URL: origin + "/v1",
      DSH_OPENAI_API_KEY: token,
    });
    await mkdir(env.DSH_HOME);
  }
  const config = join(home, "config.json");
  await writeFile(
    config,
    JSON.stringify({
      workspaces: { project: cwd },
      backends: { [backend]: program },
      policies: {
        main: {
          backends: [backend],
          workspaces: ["project"],
          codexSandbox: "read-only",
          capabilities: ["stream"],
        },
      },
      timeoutSeconds: 45,
    }),
    { mode: 0o600 },
  );
  run.client = await createKernelClient({
    binary,
    config,
    env: {},
    commitEvent(event) {
      events.push(event.type);
      if (event.type === "message.delta" && event.data.text === "partial-" + backend)
        run.streaming.resolve();
    },
  });
}

test(
  "three native engines cancel concurrently while their model streams are open",
  { timeout: 65000 },
  async (t) => {
    assert.ok(process.env.KERNEL_CODEX_BIN, "Set KERNEL_CODEX_BIN to the installed Codex CLI");
    const dir = await mkdtemp(join(tmpdir(), "kernel-cancel-"));
    const runs = ["dsh", "claude", "codex"].map((backend) => ({
      backend,
      token: randomUUID(),
      events: [],
      requests: 0,
      streaming: Promise.withResolvers(),
    }));
    const server = createServer(async (req, res) => {
      const run = runs.find((r) => req.headers.authorization === "Bearer " + r.token);
      if (!run) return res.writeHead(403).end();
      try {
        assert.equal(req.method, "POST");
        assert.equal(
          req.url.split("?")[0],
          run.backend === "claude" ? "/v1/messages" : "/v1/responses",
        );
        assert.equal(++run.requests, 1, run.backend + " retried");
        let raw = "";
        req.setEncoding("utf8");
        for await (const chunk of req) raw += chunk;
        const body = JSON.parse(raw);
        assert.equal(body.model, model);
        assert.equal(body.stream, true);
        assert.ok(JSON.stringify(body.messages ?? body.input).includes(input));
        run.response = res;
        run.tail = streamPrefix(res, run.backend);
      } catch (error) {
        run.streaming.reject(error);
        res.destroy();
      }
    });
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const origin = "http://127.0.0.1:" + server.address().port;
      for (const run of runs) await prepare(dir, origin, run);
      await Promise.all(
        runs.map(async ({ client, backend, streaming }) => {
          const start = client.start({
            backend,
            model,
            input,
            requiredCapabilities: ["stream"],
            workspaceRef: "project",
            policyRef: "main",
            executionId: randomUUID(),
            epoch: "1",
            sessionId: randomUUID(),
            runId: randomUUID(),
          });
          const ready = Promise.race([
            streaming.promise,
            client.completion.then((end) => {
              throw Error(backend + " closed before streaming: " + end.data.outcome);
            }),
          ]);
          await Promise.all([start, ready]);
        }),
      );
      for (const run of runs) assert.equal(run.response.destroyed, false, run.backend);
      await Promise.all(
        runs.map(async ({ backend, client, response, tail }) => {
          const { state } = await client.cancel();
          assert.equal(state, "requested", backend);
          // Send the withheld frames after the cancel receipt if the socket is still open.
          // Leave HTTP open so the client must disconnect.
          if (!response.destroyed) response.write(tail);
        }),
      );
      await Promise.all(
        runs.map(async ({ backend, client, response, events }) => {
          const end = await client.completion;
          assert.deepEqual(end.data, { outcome: "cancelled", cleanup: "confirmed" }, backend);
          if (!response.closed)
            await once(response, "close", {
              signal: AbortSignal.timeout(5000),
            });
          await client.close();
          assert.equal(events.at(-1), "run.closed", backend);
          for (const expected of [
            "runtime.session_bound",
            "run.input_accepted",
            "message.delta",
            "run.closed",
          ])
            assert.equal(
              events.filter((type) => type === expected).length,
              1,
              backend + " " + expected,
            );
          assert.ok(
            !events.includes("message.completed") && !events.includes("run.native_ended"),
            backend,
          );
          t.diagnostic(backend + " cancelled with confirmed cleanup and no delivery");
        }),
      );
      for (const run of runs) assert.equal(run.requests, 1, run.backend);
    } finally {
      await Promise.allSettled(runs.map((run) => run.client?.close()));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      await rm(dir, { recursive: true, force: true });
    }
  },
);

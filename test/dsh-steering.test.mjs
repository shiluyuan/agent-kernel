import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/index.mjs";
import { installSteering } from "../bridges/sdk-node/dsh-host-plugin.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";

test("DSH steering reaches the same agent once at tool and stop boundaries", async (t) => {
  const calls = [];
  let queue = [{ id: "one", text: "/literal" }];
  const server = createServer((req, res) => {
    calls.push([req.url, req.headers.authorization]);
    res.end(JSON.stringify(queue));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const listeners = {};
  const ctx = { on: (name, fn) => (listeners[name] = fn) };
  installSteering(ctx, {
    AGENT_KERNEL_DSH_STEER_PORT: server.address().port,
    AGENT_KERNEL_DSH_STEER_TOKEN: "private",
  });
  const inbox = [];
  const agent = { steer: (item) => inbox.push(item) };
  const enter = async () => ({ kind: "enter", messages: inbox.slice() });
  const step = listeners["agent/pre-step"];
  const stop = listeners["agent/turn-stopping"];
  const initial = await step({ agent }, enter);
  assert.deepEqual(initial.messages, [
    {
      id: "one",
      role: "user",
      source: { kind: "user" },
      content: [{ type: "text", text: "/literal" }],
    },
  ]);
  assert.deepEqual(await step({ agent: {} }, enter), await enter());
  await stop({ agent: {} });
  queue = [{ id: "two", text: "correction" }];
  await stop({ agent });
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].id, "two");
  queue.push({ id: "three", text: "late" });
  const tail = await step({ agent }, enter);
  assert.deepEqual(
    tail.messages.map((item) => item.id),
    ["two", "three"],
  );
  assert.deepEqual(calls, [
    ["/v1/steer/step", "Bearer private"],
    ["/v1/steer/stop", "Bearer private"],
    ["/v1/steer/step", "Bearer private"],
  ]);
});

test(
  "DSH CLI delivers steering in the same turn and keeps the workspace path local",
  { timeout: 45000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "kernel-steer-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const calls = [],
      requests = [];
    const first = { id: "step-one", text: "/literal-input" };
    const late = { id: "stop-one", text: "late-correction" };
    const server = createServer(async (req, res) => {
      if (req.url === "/v1/responses") {
        let bytes = "";
        for await (const chunk of req) bytes += chunk;
        const request = JSON.parse(bytes);
        requests.push(request);
        return sendTextResponse(
          res,
          request.model,
          "step " + requests.length,
          requests.length,
        );
      }
      if (
        req.method !== "POST" ||
        req.headers.authorization !== "Bearer test-steering"
      )
        return res.writeHead(403).end();
      calls.push(req.url);
      // Repeat the stop item on the next step to exercise the native inbox deduplication.
      const batch = [[first], [late], [late], []][calls.length - 1] ?? [];
      res.end(JSON.stringify(batch));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => server.close());
    const root = resolve(import.meta.dirname, "..");
    const config = join(dir, "config.json");
    const port = server.address().port;
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { test: dir },
        policies: {
          p: {
            backends: ["dsh"],
            workspaces: ["test"],
            capabilities: ["stream"],
          },
        },
        backends: {
          dsh: {
            command: process.execPath,
            args: [join(root, "bridges/sdk-node/bridge.mjs")],
            env: {
              HOME: dir,
              DSH_HOME: join(dir, "dsh"),
              PATH: dirname(process.execPath) + ":/usr/bin:/bin",
              DSH_OPENAI_BASE_URL: `http://127.0.0.1:${port}/v1`,
              DSH_OPENAI_API_KEY: "loopback-responses",
              AGENT_KERNEL_DSH_STEER_PORT: String(port),
              AGENT_KERNEL_DSH_STEER_TOKEN: "test-steering",
            },
          },
        },
        timeoutSeconds: 30,
      }),
    );
    const events = [];
    const client = await createKernelClient({
      binary: resolve(
        process.env.KERNEL_BIN ?? join(root, "target/debug/agent-kernel"),
      ),
      config,
      commitEvent: (event) => events.push(event),
    });
    t.after(() => client.close());
    await client.start({
      executionId: "ex",
      epoch: "1",
      sessionId: "s",
      runId: "r",
      backend: "dsh",
      workspaceRef: "test",
      policyRef: "p",
      input: "initial-question",
      requiredCapabilities: ["stream"],
      model: "external-test-model",
    });
    const end = await client.completion;
    assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
    assert.equal(end.data.cleanup, "confirmed");
    assert.deepEqual(calls, [
      "/v1/steer/step",
      "/v1/steer/stop",
      "/v1/steer/step",
      "/v1/steer/stop",
    ]);
    assert.equal(requests.length, 2);
    for (const [index, request] of requests.entries()) {
      assert.ok(
        !JSON.stringify(request).includes(dir),
        "the workspace path reached the provider",
      );
      const userText = request.input
        .filter((message) => message.role === "user")
        .flatMap((message) => message.content)
        .map((part) => part.text);
      assert.deepEqual(userText, [
        "initial-question",
        first.text,
        ...(index ? [late.text] : []),
      ]);
    }
    assert.deepEqual(
      events
        .filter((e) => e.type === "message.completed")
        .map((e) => e.data.text),
      ["step 1", "step 2"],
    );
  },
);

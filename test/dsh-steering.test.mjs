import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { createKernelClient } from "../bindings/node/dist/index.mjs";
import {
  installPromptInjection,
  installSteering,
} from "../bridges/sdk-node/dist/dsh/dsh-host-plugin.mjs";
import { openHost } from "../bridges/sdk-node/dist/dsh/dsh-host.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";


test("DSH host exposes durable injection step and apply routes", async (t) => {
  const host = await openHost({ tools: [], callbackTools: [], capabilities: [] });
  t.after(() => host.close());
  const receipts = [];
  const route = await host.bind("session-1", {
    injection: (id, state) => receipts.push([id, state]),
  });
  t.after(() => route.release());
  route.inject({ clientRequestId: "host-inject-1", text: "来自 host" });
  const endpoint = (path, body) =>
    fetch(`http://127.0.0.1:${host.env.AGENT_KERNEL_DSH_INJECT_PORT}${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer " + host.env.AGENT_KERNEL_DSH_INJECT_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({ sessionId: "session-1", ...body }),
    });
  // The old frame endpoint allows an implicit single session. Neither inbox endpoint does.
  for (const action of ["step", "apply"]) {
    const res = await endpoint("/v1/inject/" + action, {
      sessionId: undefined, clientRequestIds: ["host-inject-1"],
    });
    assert.equal(res.status, 404);
  }
  const step = await endpoint("/v1/inject/step", {}).then((response) => response.json());
  assert.deepEqual(step, [{ clientRequestId: "host-inject-1", text: "来自 host" }]);
  const applied = await endpoint("/v1/inject/apply", {
    clientRequestIds: ["host-inject-1"],
  }).then((response) => response.json());
  assert.equal(applied.state, "applied");
  await endpoint("/v1/inject/apply", { clientRequestIds: ["host-inject-1", "unknown"] });
  assert.deepEqual(receipts, [["host-inject-1", "accepted"]]);
  assert.deepEqual(await endpoint("/v1/inject/step", {}).then((response) => response.json()), []);
});
test("DSH prompt injection is model-facing and acknowledged after provider acceptance", async (t) => {
  const calls = [];
  let queue = [{ clientRequestId: "inject-1", text: "补充约束" }];
  const server = createServer(async (req, res) => {
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    calls.push([req.url, bytes ? JSON.parse(bytes) : null]);
    if (req.url === "/v1/inject/step") {
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify(queue));
    }
    if (req.url === "/v1/inject/apply") {
      const body = JSON.parse(bytes);
      queue = queue.filter((item) => !body.clientRequestIds.includes(item.clientRequestId));
      res.writeHead(200, { "content-type": "application/json" });
      return res.end(JSON.stringify({ state: "applied" }));
    }
    res.writeHead(404).end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const listeners = {};
  const ctx = { on: (name, fn) => (listeners[name] = fn) };
  installPromptInjection(ctx, {
    AGENT_KERNEL_DSH_INJECT_PORT: server.address().port,
    AGENT_KERNEL_DSH_INJECT_TOKEN: "private",
  });
  const agent = { session: { id: "session-1" }, steer() { throw Error("unexpected steer"); } };
  const enter = async () => ({ kind: "enter", messages: [] });
  const decision = await listeners["agent/pre-step"]({ agent }, enter);
  assert.deepEqual(decision.messages, [{
    id: "inject-1",
    role: "user",
    source: { kind: "injected" },
    content: [{ type: "text", text: "补充约束" }],
  }]);
  // No acknowledgement occurs before the provider has accepted the request.
  assert.equal(calls.filter(([url]) => url === "/v1/inject/apply").length, 0);
  await listeners["agent/assistant-stream"]({
    agent,
    frame: { type: "chunk", chunk: { type: "text-delta", text: "ok" } },
  });
  assert.equal(calls.filter(([url]) => url === "/v1/inject/apply").length, 1);
  assert.deepEqual(await listeners["agent/pre-step"]({ agent }, enter), await enter());
});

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
    const injected = [
      { id: "z-last", text: "same-turn-alpha" },
      { id: "a-first", text: "same-turn-beta" },
    ];
    const first = { id: "step-one", text: "/literal-input" };
    const late = { id: "stop-one", text: "late-correction" };
    const server = createServer(async (req, res) => {
      if (req.url === "/v1/responses") {
        let bytes = "";
        for await (const chunk of req) bytes += chunk;
        const request = JSON.parse(bytes);
        requests.push(request);
        if (requests.length === 1) {
          for (const { id, text } of [...injected, injected[0]]) {
            const receipt = await client.injectPrompt(text, id);
            assert.equal(receipt.state, "deferred");
          }
        }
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
            capabilities: ["stream", "prompt-injection"],
          },
        },
        backends: {
          dsh: {
            command: process.execPath,
            args: [join(root, "bridges/sdk-node/dist/bridge.mjs")],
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
      requiredCapabilities: ["stream", "prompt-injection"],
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
        ...(index ? [late.text, ...injected.map((item) => item.text)] : []),
      ]);
    }
    const states = events.filter((event) => event.type === "session.state_observed");
    assert.ok(states.length > 0);
    assert.ok(states.every((event) => event.scope === "session" && event.runId === null));
    const completed = events.filter((event) => event.type === "activity.delta");
    assert.equal(completed.length, 3);
    assert.ok(completed.every((event) => event.data.changes.status === "succeeded"));
    assert.deepEqual(
      events.filter((event) => event.type === "prompt.injection").map((event) => event.data),
      injected.map(({ id }) => ({ clientRequestId: id, state: "accepted" })),
    );
    assert.deepEqual(
      events
        .filter((e) => e.type === "message.completed")
        .map((e) => e.data.text),
      ["step 1", "step 2"],
    );
  },
);

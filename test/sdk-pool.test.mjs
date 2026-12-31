// Real SDK processes. Only the Anthropic-compatible HTTP endpoint is local.
import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { privateDir } from "./support/temp-dir.mjs";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";
import { endpoint } from "./fixtures/model-endpoint.mjs";

async function bridge(t, backend, origin, dshHome) {
  const root = await privateDir("kernel-sdk-pool-");
  const cwd = join(root, "workspace");
  await mkdir(cwd);
  const child = spawn(
    process.execPath,
    [resolve(import.meta.dirname, "../bridges/sdk-node/dist/bridge.mjs")],
    {
      cwd,
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: dirname(process.execPath) + ":/usr/bin:/bin",
        NO_PROXY: "127.0.0.1,localhost",
        AGENT_KERNEL_RUNTIME_POOL: "1",
        ...(backend === "dsh"
          ? {
              DSH_BASE_URL: origin,
              DEEPSEEK_API_KEY: "local",
              DSH_HOME: dshHome ?? join(root, "dsh"),
            }
          : {
              ANTHROPIC_BASE_URL: origin,
              ANTHROPIC_AUTH_TOKEN: "local",
              CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
              ENABLE_TOOL_SEARCH: "false",
            }),
      },
      stdio: ["pipe", "pipe", "ignore"],
    },
  );
  const done = once(child, "close");
  t.after(async () => {
    child.stdin.end();
    const timer = setTimeout(() => child.kill(), 5000);
    const [code] = await done;
    clearTimeout(timer);
    await rm(root, { recursive: true, force: true });
    assert.equal(code, 0);
  });
  const events = new Map();
  createInterface({ input: child.stdout }).on("line", (line) => {
    const { channel, frame } = JSON.parse(line);
    events.get(channel).push(frame);
  });
  return (channel, nativeSessionId = null, tools = []) => {
    const frames = [];
    events.set(channel, frames);
    const send = (frame) =>
      child.stdin.write(JSON.stringify({ channel, frame }) + "\n");
    async function get(op) {
      for (let i = 0; i < 750; i++) {
        const f = frames.find((f) => f.op === op);
        if (f) return f;
        if (frames.some((f) => f.op === "error") || child.exitCode !== null)
          break;
        await wait(20);
      }
      assert.fail(
        "Missing " +
          op +
          " for " +
          channel +
          " " +
          JSON.stringify(frames).slice(0, 500),
      );
    }
    send({
      op: "prepare",
      version: 1,
      ...(backend === "dsh" ? { dshProjection: 1, toolProjection: 1 } : { claudeProjection: 1 }),
      backend,
      cwd,
      nativeSessionId,
      model: "deepseek-v4-flash",
      capabilities: nativeSessionId ? ["stream", "native-resume"] : ["stream"],
      callbackTools: tools,
      tools: [],
      mcpServers: {},
    });
    return {
      send,
      get,
      frames,
      async expectCompleted() {
        const { outcome } = await get("end");
        if (backend === "dsh") {
          assert.deepEqual(outcome, { dshFinishReason: "completed" });
          const notices = frames.filter((f) => f.op === "dsh.notice");
          const { sessionId } = await get("ready");
          assert.ok(notices.some((f) => f.type === "turn/start"));
          assert.ok(notices.every((f) => f.sessionId === sessionId));
        } else {
          assert.equal(outcome.claudeSubtype, "success");
          assert.equal(outcome.isError, false);
        }
      },
      async start(input) {
        const { sessionId } = await get("ready");
        send({ op: "run", input });
        return sessionId;
      },
      async release(cancel = false) {
        send({ op: "release", cancel });
        const result = await get("released");
        assert.equal(result.clean, true);
      },
    };
  };
}

async function localModel(t) {
  const bodies = [],
    connected = Promise.withResolvers(),
    paused = Promise.withResolvers();
  const server = createServer(async (req, res) => {
    if (!req.url.includes("/messages")) return res.end("{}");
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    const text = JSON.stringify(body.messages);
    bodies.push(text);
    const message = {
      type: "message",
      role: "assistant",
      id: "msg_" + bodies.length,
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    };
    res.writeHead(200, { "content-type": "text/event-stream" });
    function send(type, payload = {}) {
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...payload }) +
          "\n\n",
      );
    }
    send("message_start", { message });
    send("content_block_start", {
      index: 0,
      content_block: { type: "text", text: "" },
    });
    send("content_block_delta", {
      index: 0,
      delta: {
        type: "text_delta",
        text: text.includes("marker-A") ? "A" : "B",
      },
    });
    if (JSON.stringify(body.messages.at(-1)).includes("hold-open")) {
      paused.resolve(once(res, "close").then(() => true));
      connected.resolve();
      return;
    }
    send("content_block_stop", { index: 0 });
    send("message_delta", {
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 3 },
    });
    send("message_stop");
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    bodies,
    connected: connected.promise,
    disconnected: paused.promise,
  };
}

for (const backend of ["dsh", "claude"]) {
  test(
    backend +
      " pooled native session reuse, scoped cancellation and fresh identity",
    { timeout: 45000 },
    async (t) => {
      const model = await localModel(t);
      const open = await bridge(t, backend, model.origin);
      const first = open("first");
      const id = await first.start("marker-A");
      await first.expectCompleted();
      await first.release();

      const next = open("next", id);
      assert.equal(await next.start("follow-up"), id);
      await next.expectCompleted();
      assert.match(model.bodies.at(-1), /marker-A/);
      assert.equal(
        next.frames.find((f) => f.type === "message.completed").data.text,
        "A",
      );
      if (backend === "claude") {
        for (const turn of [first, next]) {
          const { usage } = (await turn.get("end")).outcome;
          assert.equal(usage.input_tokens, 8);
          assert.equal(usage.output_tokens, 3);
        }
      }
      await next.release();

      const hold = open("hold", id);
      assert.equal(await hold.start("hold-open"), id);
      // Status and step events may precede the upstream HTTP request.
      // Exercise cancellation while the provider stream is actually open.
      await Promise.all([model.connected, hold.get(backend === "dsh" ? "dsh.notice" : "event")]);
      const other = backend === "dsh" ? open("other") : null;
      const waiting = other?.start("marker-B");
      await hold.release(true);
      assert.equal(await model.disconnected, true);
      assert.ok(!hold.frames.some((f) => f.op === "end"));

      const recovery = open("recovery", id);
      assert.equal(await recovery.start("post-cancel"), id);
      await recovery.expectCompleted();
      const request = model.bodies.find((body) => body.includes("post-cancel"));
      assert.match(request, /marker-A/);
      assert.doesNotMatch(request, /marker-B/);
      await recovery.release();

      const fresh = other ?? open("fresh");
      assert.notEqual(await (waiting ?? fresh.start("marker-B")), id);
      await fresh.expectCompleted();
      assert.equal(
        fresh.frames.find((f) => f.type === "message.completed").data.text,
        "B",
      );
      assert.doesNotMatch(
        model.bodies.find((body) => body.includes("marker-B")),
        /marker-A/,
      );
      await fresh.release();
    },
  );
}

test(
  "DSH multiplexes the same upstream tool ID with independent callbacks",
  { timeout: 40000 },
  async (t) => {
    const service = await endpoint("dsh-host");
    t.after(service.stop);
    const open = await bridge(t, "dsh", service.url);
    const tools = [
      {
        name: "lookup",
        description: "Lookup",
        inputSchema: {
          type: "object",
          properties: { word: { type: "string" } },
        },
      },
    ];
    const pair = ["left", "right"].map((ch) => open(ch, null, tools));
    const ids = await Promise.all(pair.map((p, i) => p.start("marker-" + i)));
    assert.notEqual(ids[0], ids[1]);
    const [a, b] = await Promise.all(pair.map((p) => p.get("ask")));
    assert.equal(a.data.callId, b.data.callId);
    pair[1].send({
      op: "reply",
      id: b.data.requestId,
      data: { status: "denied" },
    });
    pair[0].send({
      op: "reply",
      id: a.data.requestId,
      data: { status: "succeeded", output: "host-result-41" },
    });
    for (const [i, p] of pair.entries()) {
      await p.expectCompleted();
      assert.equal(
        p.frames.find((f) => f.op === "tool.result").data.hostStatus,
        i ? "denied" : "succeeded",
      );
      assert.equal(
        p.frames.filter((f) => f.type === "message.completed").length,
        1,
      );
      await p.release();
    }
  },
);

test(
  "DSH cancellation while preparing does not dispatch a prompt or poison the next channel",
  { timeout: 30000 },
  async (t) => {
    const model = await localModel(t);
    const open = await bridge(t, "dsh", model.origin);
    const dropped = open("abandoned");
    await dropped.release(true);
    assert.deepEqual(model.bodies, []);
    const live = open("ready");
    await live.start("marker-A");
    await live.expectCompleted();
    await live.release();
    assert.equal(model.bodies.length, 1);
  },
);

test("DSH reports an interrupted ownership wait without retiring a healthy pool", { timeout: 30000 }, async (t) => {
  const { createHandoff } = await import("../bridges/sdk-node/dist/dsh/dsh-handoff.mjs");
  const home = await privateDir("kernel-writer-");
  const model = await localModel(t);
  const open = await bridge(t, "dsh", model.origin, home);
  const owner = await createHandoff(home);
  t.after(async () => {
    await owner.close();
    await rm(home, { recursive: true, force: true });
  });
  const sessionId = "writer-with-an-existing-lock";
  await owner.acquire(sessionId);
  const waiting = open("waiting", sessionId);
  const requests = join(home, ".agent-kernel", "dsh-v1", "requests");
  for (let n = 0; n < 500 && !(await readdir(requests)).length; n++)
    await wait(20);
  assert.equal((await readdir(requests)).length, 1);
  await waiting.release(true);
  assert.equal((await waiting.get("released")).handoffInterruptedAt, "preparing");
  assert.deepEqual(await readdir(requests), []);
  assert.deepEqual(model.bodies, []);
  const next = open("next");
  await next.start("marker-A");
  await next.expectCompleted();
  await next.release();
  assert.equal(model.bodies.length, 1);
});

test("DSH release revokes old stream and callback keys even when the same session reopens", async (t) => {
  const { openHost } = await import("../bridges/sdk-node/dist/dsh/dsh-host.mjs");
  const events = [];
  const host = await openHost(
    {
      capabilities: ["stream"],
      tools: [],
      callbackTools: [{ name: "lookup" }],
    },
    undefined,
    true,
  );
  t.after(() => host.close());
  const { AGENT_KERNEL_DSH_PORT: port, AGENT_KERNEL_DSH_TOKEN: token } =
    host.env;
  const output = {
    event(type, data) {
      events.push([type, type === "tool.started" ? data : data.text]);
    },
    ask(type, data) {
      events.push([type, data.input]);
      return { status: "succeeded" };
    },
  };
  const sessionId = "same";
  const first = await host.bind(sessionId, output);
  await first.release();
  const second = await host.bind(sessionId, output);
  assert.notEqual(first.key, second.key);
  async function post(path, body) {
    const response = await fetch("http://127.0.0.1:" + port + "/" + path, {
      method: "POST",
      headers: { authorization: "Bearer " + token },
      body: JSON.stringify(body),
    });
    await response.text();
    return response.status;
  }
  const callback = {
    sessionId,
    tool: "lookup",
    callId: "same",
    input: "value",
  };
  const injection = { sessionId, clientRequestIds: ["current"] };
  second.inject({ clientRequestId: "current", text: "new generation" });
  for (const action of ["step", "apply"]) {
    assert.equal(await post("v1/inject/" + action, injection), 404);
    assert.equal(await post("v1/inject/" + action, { ...injection, key: first.key }), 404);
  }
  assert.equal(second.injectionStep().length, 1);
  assert.equal(await post("v1/inject/apply", { ...injection, key: second.key }), 200);
  assert.deepEqual(second.injectionStep(), []);
  assert.equal(await post("call", { ...callback, key: first.key }), 404);
  assert.equal(await post("call", callback), 404);
  assert.equal(
    await post("frames", {
      frames: [
        { sessionId, key: first.key, attemptId: "1", text: "stale" },
        { sessionId, key: second.key, attemptId: "1", text: "ok" },
      ],
    }),
    200,
  );
  assert.equal(await post("call", { ...callback, key: second.key }), 200);
  assert.deepEqual(events, [
    ["message.delta", "ok"],
    ["tool.started", { callId: "same", name: "lookup", input: "value" }],
    ["tool", "value"],
  ]);
  await second.release();
});

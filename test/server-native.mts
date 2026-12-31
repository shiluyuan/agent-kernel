// Real kernel and installed engines, with all model traffic on loopback.
// Compare resumed turns on the same transcript. Setup, cold server startup
// and the final two-session isolation check are outside both timing samples.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  createKernelClient,
  createKernelServer,
} from "../bindings/node/dist/index.mjs";
import { sendTextResponse } from "./fixtures/responses-stream.mjs";
import { goRuntime } from "./support/go-runtime.mjs";

const root = resolve(process.env.KERNEL_SOURCE_ROOT ?? process.cwd());
const binary = resolve(
  process.env.KERNEL_BIN ?? join(root, "target/release/agent-kernel"),
);
const model = "deepseek-v4.1-flash";
const rounds = Number(process.env.KERNEL_SERVER_ROUNDS ?? 5);
assert.ok(Number.isSafeInteger(rounds) && rounds > 0 && rounds <= 100);

function reply(res, body, text) {
  const id = randomUUID();
  if (!body.messages) return sendTextResponse(res, body.model, text, id);
  res.writeHead(200, { "content-type": "text/event-stream" });
  function send(type, data = {}) {
    res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  }
  send("message_start", {
    message: {
      id,
      role: "assistant",
      type: "message",
      model: body.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    },
  });
  send("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  });
  send("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text },
  });
  send("content_block_stop", { index: 0 });
  send("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 3 },
  });
  send("message_stop");
  res.end();
}

function summarize(samples) {
  const requestMs = samples.map((s) => s.requestMs);
  const sorted = requestMs.toSorted((a, b) => a - b);
  const mid = (sorted.length - 1) / 2;
  return {
    kernelPids: [...new Set(samples.map((s) => s.kernelPid))],
    backendPids: [...new Set(samples.map((s) => s.backendPid))],
    requestMs,
    p50Ms: (sorted[Math.floor(mid)] + sorted[Math.ceil(mid)]) / 2,
  };
}

async function exercise(backend) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-server-"));
  const config = join(dir, "worker.json");
  const token = randomUUID();
  const pending = new Map();
  let service, failure;
  const server = createServer(async (req, res) => {
    const received = performance.now();
    try {
      const auth = req.headers.authorization ?? req.headers["x-api-key"];
      if (auth !== "Bearer " + token && auth !== token)
        return res.writeHead(403).end();
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      // Only the engine supplies history. Compare every synthetic marker,
      // its role and position, including the previous assistant replies.
      const history = (body.messages ?? body.input ?? []).flatMap((entry) =>
        (
          JSON.stringify(entry.content ?? "").match(
            /(?:ASK|ACK)-[a-f0-9]{8}-\d+/g,
          ) ?? []
        ).map((text) => [entry.role, text]),
      );
      if (!history.length) return res.writeHead(422).end();
      const input = history.at(-1)[1];
      const turn = pending.get(input);
      assert.ok(turn, "Stale or misrouted model request");
      assert.equal(turn.requestMs, undefined, "Duplicate model submission");
      assert.deepEqual(
        history,
        turn.history,
        "Incomplete or crossed transcript",
      );
      turn.requestMs = Math.round((received - turn.start) * 100) / 100;
      const send = () => reply(res, body, input.replace("ASK-", "ACK-"));
      if (!turn.pair) return send();
      // Hold both responses until both requests arrive, then answer in
      // reverse order to expose reply routing based on arrival order.
      turn.pair.push(send);
      if (turn.pair.length === 2)
        for (const respond of turn.pair.reverse()) respond();
    } catch (error) {
      failure ??= error;
      res.writeHead(400).end();
    }
  });

  async function turn(session, pair) {
    const n = session.history.length / 2 + 1;
    const marker = session.sessionId.slice(0, 8) + "-" + n;
    const input = "ASK-" + marker;
    const expected = "ACK-" + marker;
    const spec = {
      executionId: randomUUID(),
      epoch: String(n),
      sessionId: session.sessionId,
      runId: randomUUID(),
      backend,
      workspaceRef: "project",
      policyRef: "main",
      model,
      input,
      nativeSessionId: session.nativeSessionId,
      requiredCapabilities: ["stream", "native-resume"],
    };
    const events = [];
    function commitEvent(event) {
      assert.equal(event.sessionId, spec.sessionId);
      assert.equal(event.executionId, spec.executionId);
      if (event.scope === "run") assert.equal(event.runId, spec.runId);
      events.push(event);
    }
    const data = (type) =>
      events.filter((e) => e.type === type).map((e) => e.data);
    const record = { history: [...session.history, ["user", input]], pair };
    pending.set(input, record);
    let client;
    try {
      record.start = performance.now();
      client = service
        ? await service.createClient({ commitEvent })
        : await createKernelClient({ binary, config, env: {}, commitEvent });
      await client.start(spec);
      const end = await client.completion;
      if (failure) throw failure;
      assert.equal(end.data.outcome, "succeeded", JSON.stringify(end.data));
      assert.equal(end.data.cleanup, "confirmed");
      assert.equal(data("run.closed").length, 1);
      assert.ok(Number.isFinite(record.requestMs), "Missing model request");
      assert.deepEqual(
        data("message.completed").map((m) => m.text),
        [expected],
      );
      assert.equal(
        data("message.delta")
          .map((m) => m.text)
          .join(""),
        expected,
      );
      const bound = data("runtime.session_bound");
      assert.equal(bound.length, 1);
      assert.ok(bound[0].nativeSessionId);
      session.nativeSessionId ??= bound[0].nativeSessionId;
      assert.equal(bound[0].nativeSessionId, session.nativeSessionId);
      session.history.push(["user", input], ["assistant", expected]);
      const processes = data("runtime.process_bound");
      assert.equal(processes.length, 1);
      const backendPid = processes[0].pid;
      assert.ok(client.pid > 0 && backendPid > 0);
      return { kernelPid: client.pid, backendPid, requestMs: record.requestMs };
    } finally {
      pending.delete(input);
      await client?.close();
    }
  }

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const origin = "http://127.0.0.1:" + server.address().port;
    const { program, cwd } = await goRuntime(
      backend,
      dir,
      { origin, token, model },
      join(root, "bridges/sdk-node/dist/bridge.mjs"),
      process.env.KERNEL_CODEX_BIN ??
        join(root, "bridges/codex-cli/node_modules/.bin/codex"),
    );
    const capabilities = ["stream", "native-resume"];
    await writeFile(
      config,
      JSON.stringify({
        workspaces: { project: cwd },
        backends: { [backend]: program },
        policies: {
          main: { backends: [backend], workspaces: ["project"], capabilities },
        },
        timeoutSeconds: 60,
      }),
      { mode: 0o600 },
    );
    const primary = { sessionId: randomUUID(), history: [] };
    const peer = { sessionId: randomUUID(), history: [] };
    const first = await turn(primary);
    const baseline = [];
    for (let i = 0; i < rounds; i++) baseline.push(await turn(primary));
    const cold = summarize([first, ...baseline]);
    assert.equal(cold.kernelPids.length, rounds + 1);
    assert.equal(cold.backendPids.length, rounds + 1);

    service = createKernelServer({
      binary,
      config,
      env: {},
      maxWorkers: 2,
      idleMs: 60000,
    });
    const startup = await turn(primary);
    assert.ok(!cold.kernelPids.includes(startup.kernelPid));
    assert.ok(!cold.backendPids.includes(startup.backendPid));
    const warm = [];
    for (let i = 0; i < rounds; i++) warm.push(await turn(primary));

    const other = await turn(peer);
    const pair = [];
    const [a, b] = await Promise.all([turn(primary, pair), turn(peer, pair)]);
    assert.equal(pair.length, 2);
    assert.notEqual(primary.nativeSessionId, peer.nativeSessionId);
    for (const result of [...warm, a, other, b])
      assert.equal(result.kernelPid, startup.kernelPid);
    for (const result of [...warm, a])
      assert.equal(result.backendPid, startup.backendPid);
    assert.equal(other.backendPid, b.backendPid);
    assert.equal(a.backendPid === b.backendPid, backend !== "claude");
    await service.close();
    service = undefined;
    if (failure) throw failure;
    console.log(
      JSON.stringify({
        backend,
        rounds,
        unpooled: summarize(baseline),
        server: summarize(warm),
        concurrentBackendPids: [a.backendPid, b.backendPid],
      }),
    );
  } finally {
    try {
      await service?.close();
    } finally {
      server.close();
      server.closeAllConnections();
      await rm(dir, { recursive: true, force: true });
    }
  }
}

for (const backend of ["codex", "dsh", "claude"]) await exercise(backend);

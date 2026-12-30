import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Writable } from "node:stream";
import { finished } from "node:stream/promises";
import test from "node:test";
import {
  createKernelClient,
  createRuntimePool,
} from "../bindings/node/index.mjs";
import { FRAME_LIMIT, frameTransport } from "../bindings/node/worker-frames.mjs";

// Echo catalog requests. On a turn, ask the host for a result, echo that
// result back in a terminal event, and require its ACK before shutdown.
const peer = `#!/usr/bin/env node
import { createInterface } from "node:readline";
const turns = new Map();
for await (const line of createInterface({ input: process.stdin })) {
  const { channel, frame, close } = JSON.parse(line);
  const send = (data) => console.log(JSON.stringify({ channel, ...data }));
  if (close) {
    send({ closed: true });
    continue;
  }
  const { id, method, params, result } = frame;
  const reply = (data) => send({ frame: { jsonrpc: "2.0", ...data } });
  if (method === "kernel.catalog" && params.policyRef === "invalid") {
    reply({ jsonrpc: "bad", id });
    continue;
  }
  if (method === "kernel.initialize") {
    reply({ id, result: { features: ["durable-ack"] } });
    continue;
  }
  if (id === "tool") {
    reply({ method: "runtime.event", params: {
      ...turns.get(channel), eventVersion: 1, type: "run.closed",
      scope: "run", runtimeSequence: "1", data: result,
    }});
    continue;
  }
  if (method === "events.ack" && params.through === "1") turns.delete(channel);
  if (method === "kernel.shutdown" && turns.has(channel)) process.exit(3);
  reply({ id, result: params });
  if (method === "run.start") {
    turns.set(channel, params);
    reply({ method: "host.tool.invoke", id: "tool", params });
  }
}
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "kernel-frames-"));
  const binary = join(dir, "peer.mjs");
  const config = join(dir, "config.json");
  await writeFile(binary, peer, { mode: 0o700 });
  await writeFile(config, "{}");
  const runtimePool = createRuntimePool({ maxWorkers: 1 });
  const clients = [];
  t.after(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await runtimePool.close();
    await rm(dir, { recursive: true, force: true });
  });
  return async (spec, options = {}) => {
    const client = await createKernelClient({
      binary,
      config,
      env: { PATH: dirname(process.execPath) },
      runtimePool,
      runtimeOwnerId: "owner",
      runtimeSpec: spec,
      requestTimeoutMs: 3000,
      closeTimeoutMs: 3000,
      commitEvent() {},
      ...options,
    });
    clients.push(client);
    return client;
  };
}

const route = { backend: "dsh", sessionId: "a" };
const turn = { ...route, runId: "run", executionId: "exec", epoch: "1" };

test("pooled RPC encodes the request once and decodes the reply once", async (t) => {
  const connect = await fixture(t);
  const client = await connect(route);
  const encode = t.mock.method(JSON, "stringify");
  const decode = t.mock.method(JSON, "parse");
  const policyRef = "策略\n🧭";
  assert.deepEqual(await client.catalog(policyRef, "w"), {
    policyRef,
    workspaceRef: "w",
  });
  const rpc = (v) => (v?.frame ?? v)?.jsonrpc === "2.0";
  assert.equal(encode.mock.calls.filter((c) => rpc(c.arguments[0])).length, 1);
  assert.equal(decode.mock.calls.filter((c) => rpc(c.result)).length, 1);
});

test("a bad reply or oversized request does not retire a sibling lease", async (t) => {
  const connect = await fixture(t);
  const a = await connect(route);
  const b = await connect({ ...route, sessionId: "b" });
  const c = await connect({ ...route, sessionId: "c" });
  assert.equal(a.pid, b.pid);
  assert.equal(b.pid, c.pid);
  await assert.rejects(a.catalog("invalid", "w"), /Invalid worker frame/);
  await assert.rejects(
    b.catalog("大".repeat(Math.ceil(FRAME_LIMIT / 3)), "w"),
    /envelope too large/,
  );
  await Promise.all([a.close(), b.close()]);
  assert.deepEqual(await c.catalog("valid", "w"), {
    policyRef: "valid",
    workspaceRef: "w",
  });
  await c.close();
});

test("admission snapshots nested route fields without accessing turn data", async (t) => {
  const connect = await fixture(t);
  const tools = [{ name: "read", transport: "callback" }];
  const result = { status: "succeeded", output: '工具\n"},"close":true}' };
  const opening = connect(
    {
      ...route,
      tools,
      get history() {
        assert.fail("admission read history");
      },
      get attachments() {
        assert.fail("admission read attachments");
      },
    },
    { invokeTool: () => result },
  );
  tools[0].name = "write";
  const client = await opening;
  await assert.rejects(client.start({ ...turn, tools }), {
    code: "RUNTIME_SCOPE_MISMATCH",
  });
  tools[0].name = "read";
  await client.start({ ...turn, tools });
  assert.deepEqual((await client.completion).data, result);
  await client.close();
});

test("nested route objects ignore key order but retain array and value identity", async (t) => {
  const connect = await fixture(t);
  const tools = [{ name: "read", transport: "callback" }, { name: "write", transport: "callback" }];
  const reordered = tools.map(({ name, transport }) => ({ transport, name }));
  const a = await connect({ ...route, tools });
  const b = await connect({ ...route, sessionId: "b", tools: reordered });
  assert.equal(a.pid, b.pid);
  await a.preview({ ...turn, tools: reordered });
  for (const changed of [reordered.toReversed(), [reordered[0], { ...reordered[1], name: "ask" }]]) {
    await assert.rejects(a.preview({ ...turn, tools: changed }), { code: "RUNTIME_SCOPE_MISMATCH" });
  }
});

test("object and tool writes count envelope bytes and exclude the LF", async () => {
  for (const channel of [undefined, "test-channel"]) {
    let written = 0;
    const input = {
      write(line, done) {
        assert.equal(Buffer.byteLength(line), FRAME_LIMIT + 1);
        written++;
        done();
      },
    };
    const frames = frameTransport({ input, channel });
    const frame = { result: "" };
    const wire = channel ? { channel, frame } : frame;
    const left = FRAME_LIMIT - Buffer.byteLength(JSON.stringify(wire));
    frame.result = "字".repeat(Math.floor(left / 3)) + "x".repeat(left % 3);
    await frames.write(frame);
    await frames.writeLine(JSON.stringify(frame));
    frame.result += "x";
    await assert.rejects(frames.write(frame), /too large/);
    await assert.rejects(frames.writeLine(JSON.stringify(frame)), /too large/);
    assert.equal(written, 2);
  }
});

test("queued writes keep their original values and wait for stream callbacks", async () => {
  const writes = [];
  const input = new Writable({
    decodeStrings: false,
    highWaterMark: 1,
    write(line, enc, done) {
      writes.push({ line, done });
    },
  });
  const frames = frameTransport({ input, channel: "a" });
  const request = { params: { text: "before" } };
  let flushed = false;
  const first = frames.write({ id: 1 }).then(() => {
    flushed = true;
  });
  const second = frames.write(request);
  request.params.text = "after";
  frames.end();
  await Promise.resolve();
  assert.equal(input.writableEnded, true);
  assert.equal(input.writableFinished, false);
  assert.equal(flushed, false);
  assert.equal(writes.length, 1);
  writes[0].done();
  await first;
  assert.equal(JSON.parse(writes[1].line).frame.params.text, "before");
  writes[1].done();
  await Promise.all([second, finished(input)]);
  assert.equal(input.writableFinished, true);
});

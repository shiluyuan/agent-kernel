import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { AgentApp, HostError } from "../bindings/node/dist/managed/index.mjs";
import { deployment } from "./fixtures/managed-deployment.mjs";

const base = fileURLToPath(new URL("../examples/apps/", import.meta.url));
const hello = join(base, "hello");
const binary = process.env.AGENT_KERNEL_HOST;
const integration = {skip: !binary && "set AGENT_KERNEL_HOST to the managed binary", timeout: 45000};

test("managed SDK fails closed on missing or unverified binaries", async () => {
  await assert.rejects(AgentApp.load(hello, {binary: join(base, "absent")}),
    {code:"HOST_BINARY_NOT_FOUND"});
  await assert.rejects(AgentApp.load(hello, {binary:process.execPath, sha256:"0".repeat(64)}),
    {code:"HOST_DIGEST_MISMATCH"});
  const builder = AgentApp.builder(hello).tool("a", async () => 1);
  assert.throws(() => builder.tool("a", async () => 2), TypeError);
});

test("managed Host streams, replays exclusively, and never resubmits on reconnect", integration, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "managed-node-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const db = join(dir, "history.sqlite");
  const sha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
  const app = await AgentApp.load(hello, {binary, db, sha256});
  const events = [];
  let run, receipt;
  try {
    assert.equal((await app.preview()).definition.appDigest, app.appDigest);
    await assert.rejects(app.quickstart("x".repeat(2 * 1024 * 1024)), {code:"FRAME_TOO_LARGE"});
    await assert.rejects(app.quickstart("skip", {signal:AbortSignal.abort()}), {name:"AbortError"});
    run = await app.start("session", {requestId:"id1", input:"你好"});
    for await (const event of run.events()) events.push(event);
    receipt = await run.result();
    assert.equal(receipt.text,"echo 你好");
    assert.equal(run.cursor,receipt.cursor);
    assert.equal(events.at(-1).type,"run.status");
  } finally {
    await app.close();
  }
  await app.close();
  await assert.rejects(app.preview(), (e) => e instanceof HostError && e.code === "CLIENT_CLOSED");
  const reopened = await AgentApp.load(hello, {binary, db});
  try {
    const restored = reopened.resume("session", run.runId);
    const rows = [];
    for await (const event of restored.events(events[0].sequence)) rows.push(event);
    assert.deepEqual(rows,events.slice(1));
    assert.deepEqual(await restored.result(),receipt);
    assert.equal((await reopened.quickstart("ok")).text,"echo ok");
  } finally {
    await reopened.close();
  }
});

test("reverse callbacks may reenter; an AbortSignal cancels the active run", integration, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "managed-callback-"));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const {path} = await deployment(dir);
  let called = 0;
  const app = await AgentApp.builder(join(base, "gewu"),
    {binary,db:join(dir,"db.sqlite"),deployment:path})
    .tool("lookup_definition", async () => ({definition:"daily"}))
    .tool("query_metrics", async () => {
      assert.ok(await app.check());
      called++;
      return {count:42};
    })
    .hook("confirm_scope", async () => ({decision:"allow"}))
    .build();
  try {
    assert.equal((await app.quickstart("simple")).text,"visits=42");
    assert.equal(called,1);
    const stop = new AbortController();
    const run = await app.start("cancel", {input:"cancel", requestId:"id2", signal:stop.signal});
    for await (const event of run.events()) {
      if (event.type === "message.delta") {
        stop.abort();
        break;
      }
    }
    assert.equal((await run.result()).status,"cancelled");
  } finally {
    await app.close();
  }
});

const peer = fileURLToPath(new URL("../bindings/python/tests/peer.py", import.meta.url));

test("both clients reject unknown codes, foreign events and duplicate sequences", {timeout:15000}, async () => {
  for (const scenario of ["bad_error", "bad_status", "wrong_owner", "duplicate_event"]) {
    const app = await AgentApp.load(scenario, { binary: peer });
    try {
      if (scenario.startsWith("bad_")) {
        await assert.rejects(app.quickstart("hi"), {code:"PROTOCOL_ERROR"});
      } else {
        const run = app.resume("s", "r");
        const seen = [];
        const count = scenario === "wrong_owner" ? 0 : 1;
        await assert.rejects(async () => {
          for await (const event of run.events()) seen.push(event);
        }, {code:"PROTOCOL_ERROR",cursor:count});
        assert.equal(seen.length, count);
      }
    } finally {
      await app.close();
    }
  }
});

test("shared peer covers redacted callbacks, out-of-order control and disconnect", {timeout:15000}, async () => {
  const app = await AgentApp.builder("callbacks", { binary: peer })
    .tool("lookup", async ({ n }) => {
      assert.ok((await app.preview()).ready);
      return { value: n };
    })
    .hook("verify", async () => { throw new Error("must not be disclosed"); })
    .build();
  try {
    assert.equal((await app.quickstart("hi")).text, "你好");
  } finally {
    await app.close();
  }
  const slow = await AgentApp.load("slow", {binary:peer});
  try {
    const run = await slow.start("s", {requestId:"one", input:"hi"});
    const watch = run.events().next();
    assert.equal((await run.cancel("stop")).state, "requested");
    assert.ok((await watch).done);
  } finally {
    await slow.close();
  }
  const retry = await AgentApp.load("disconnect_after", {binary:peer});
  try {
    const stream = retry.resume("s", "r").events();
    assert.equal((await stream.next()).value.sequence, 1);
    await assert.rejects(stream.next(), {code:"DISCONNECTED",cursor:1});
  } finally {
    await retry.close();
  }
});

test("watch projects only matching sequences and keeps the last delivered cursor", async () => {
  const data = { toJSON() { throw Error("private event escaped the adapter"); } };
  const row = sequence => ({ runId: "r", sessionId: "s", version: 1, type: "text", data, sequence });
  const pages = [
    { events: [row(2)], cursor: 4, done: false },
    { events: [row(6), row(8)], cursor: 7, done: true },
  ];
  const queries = [];
  const app = new AgentApp({
    request(method, { after }) {
      assert.equal(method, "watch");
      queries.push(after);
      return pages.shift();
    },
  });
  const run = app.resume("s", "r");
  const stream = run.events();
  assert.equal((await stream.next()).value.data, data);
  assert.equal(run.cursor, 2);
  assert.equal((await stream.next()).value.sequence, 6);
  await assert.rejects(stream.next(), { code: "PROTOCOL_ERROR", cursor: 6 });
  assert.deepEqual(queries, [0, 4]);
  assert.equal(run.cursor, 6);
});

test("closed runs no longer send cancellation commands", async () => {
  const connection = new AbortController();
  const calls = [];
  const app = new AgentApp({
    signal: connection.signal,
    request(method) {
      calls.push(method);
      return { sessionId: "s", runId: "r", created: true, cursor: 0 };
    },
  });
  const caller = new AbortController();
  await app.start("s", { requestId: "one", input: "test", signal: caller.signal });
  connection.abort();
  caller.abort();
  assert.deepEqual(calls, ["open"]);
});

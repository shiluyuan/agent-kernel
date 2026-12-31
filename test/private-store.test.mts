import assert from "node:assert/strict";
import { Readable } from "node:stream";
import test from "node:test";
import { createHostApi, createWorkspaceApi } from "../bindings/host/dist/http.mjs";
import { privateStore } from "../bindings/host/dist/private-store.mjs";
import { openSingleAgent } from "../bindings/host/dist/single-agent.mjs";
import { createPreferenceHandler, openPreferenceStore } from "../bindings/host/dist/preferences.mjs";
import { createWorkspaceService, workspaceAccess } from "../bindings/host/dist/workspace-service.mjs";

test("nested private writes roll back to their own savepoint and preserve the connection timeout", t => {
  const { db, atomic, commands } = privateStore(":memory:", "records", { timeout: 3000 });
  t.after(() => db.close());
  assert.equal(db.prepare("PRAGMA busy_timeout").get().timeout, 3000);
  atomic(() => {
    commands.write("scope", "name", Buffer.from("first"));
    assert.throws(() => atomic(() => {
      commands.write("scope", "name", Buffer.from("second"));
      throw Error("abort stage");
    }), /abort stage/);
  });
  assert.equal(Buffer.from(commands.read("scope", "name").payload).toString(), "first");
});

test("a full note store accepts corrections and rejects a stale or oversized addition atomically", t => {
  const store = openSingleAgent({ filename: ":memory:", identity: "owner", createSessionContext() {} });
  t.after(() => store.close());
  const save = (s, id) => store.change(s, { type: "remember", id, content: "value" });
  let state = store.snapshot();
  for (let i = 0; i < 32; i++) state = save(state, String(i));
  assert.throws(() => save(state, "full"), { code: "LIMIT" });
  assert.throws(() => save({ ...state, revision: String(state.revision) }, "0"), { code: "STALE" });
  assert.deepEqual(store.snapshot(), state);
  const updated = save(state, "0");
  assert.equal(updated.memories.length, 32);
  assert.equal(updated.revision, state.revision + 1);
});

test("preference size and revision checks never commit a rejected body", async t => {
  const store = openPreferenceStore({ path: ":memory:", validate: () => true });
  t.after(() => store.close());
  const owner = { org: "org", scope: "agent", subject: "user" };
  const handle = createPreferenceHandler({ store, authorize: () => owner });
  const put = body => handle(new Request("https://test.invalid/?scope=agent", {
    method: "PUT", headers: { "content-type": "application/json", "if-match": '"0"' }, body,
  }));
  assert.equal((await put("x".repeat(66561))).status, 413);
  assert.equal((await put(JSON.stringify({ value: { id: "x".repeat(65536) } }))).status, 400);
  assert.equal((await put('{"rollback":1}')).status, 400);
  assert.equal(store.read(owner).revision, 0);
});

test("workspace routes reject inherited names and recheck history access after a version read", async t => {
  const calls = [];
  const store = {
    workspace: {}, results: {},
    operations: { listAnswerVersions() { calls.push("read"); return { items: ["sensitive"] }; } },
  };
  const service = createWorkspaceService({
    host: { [workspaceAccess]: { store } },
    authorize(_, action) {
      calls.push(action);
      return action !== "readTurnWindow" || !calls.includes("read");
    },
  });
  t.after(() => service.close());
  const call = method => service.call({ ownerId: "o", actorId: "a" }, method, { sessionId: "s" });
  for (const method of ["constructor", "__proto__", "toString", ["readResult"]])
    await assert.rejects(call(method), { code: "NOT_FOUND" });
  await assert.rejects(call("listAnswerVersions"), { code: "DENIED" });
  assert.deepEqual(calls, ["listAnswerVersions", "readTurnWindow", "read", "listAnswerVersions", "readTurnWindow"]);
});

test("the shared HTTP adapter keeps strict UTF-8, request limits and separate error vocabularies", async () => {
  let calls = 0;
  const rejected = () => {
    calls++;
    throw Object.assign(new Error("private diagnostic"), { code: "EXPIRED" });
  };
  const host = createHostApi({ authenticate: () => "o", host: { start: rejected } });
  const workspace = createWorkspaceApi({
    authenticate: () => ({ ownerId: "o", actorId: "a" }),
    service: { call: rejected },
  });
  async function post(api, url, bytes) {
    const req = Object.assign(Readable.from([bytes]), {
      method: "POST", url, headers: { "content-type": "application/json; charset=utf-8" },
    });
    const res = {
      setHeader() {},
      writeHead(status) { this.status = status; return this; },
      end(data) { this.data = JSON.parse(data); },
    };
    await api(req, res);
    return [res.status, res.data.error];
  }
  const valid = Buffer.from('{"sessionId":"s","clientRequestId":"id","input":"ok"}');
  const broken = Buffer.from(valid);
  broken[broken.indexOf("ok")] = 0xff;
  for (const [api, route] of [[host, "/run"], [workspace, "/workspace/submitTurn"]]) {
    assert.deepEqual(await post(api, route, broken), [400, "INVALID"]);
    assert.deepEqual(await post(api, route, Buffer.alloc(65537)), [413, "TOO_LARGE"]);
  }
  assert.deepEqual(await post(host, "data:constructor", valid), [404, "NOT_FOUND"]);
  assert.equal(calls, 0);
  assert.deepEqual(await post(host, "/run", valid), [500, "HOST_ERROR"]);
  assert.deepEqual(await post(workspace, "/workspace/submitTurn", valid), [410, "EXPIRED"]);
  assert.equal(calls, 2);
});

test("an in-place grant revocation cannot mutate the directory snapshot used for publication", async t => {
  const current = ["s"];
  const store = {
    results: {}, operations: {},
    workspace: { listSessions: () => ({ items: [{ sessionId: "s", title: "private" }] }) },
  };
  let reads = 0;
  const service = createWorkspaceService({
    host: { [workspaceAccess]: { store } },
    visibleSessionIds: () => current,
    authorize(_, action) {
      if (action === "listSessions" && ++reads === 2) current.pop();
      return true;
    },
  });
  t.after(() => service.close());
  await assert.rejects(service.call({ ownerId: "o", actorId: "a" }, "listSessions"), { code: "DENIED" });
  assert.equal(reads, 2);
});

// Differential replay against a trusted, offline copy of the previous bindings.
// Compare each receipt, error and committed snapshot, including failed writes.
import assert from "node:assert/strict";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";

if (!process.argv[2]) throw Error("Expected previous bindings directory");
async function load(dir) {
  const modules = await Promise.all(["node/driver-spi", "node/portable-transcript",
    "node/workflow", "host/store"].map(name => import(pathToFileURL(resolve(dir, name + ".mjs")))));
  return Object.assign({}, ...modules);
}
const [oldPath, newPath = "bindings"] = process.argv.slice(2).filter(arg => arg !== "--bench");
const previous = await load(oldPath), current = await load(newPath);
const source = { sessionId: "s", executionId: "e", runId: "r", epoch: "1" };
let seed = 137;
const pick = rows => rows[(seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % rows.length];
function attempt(callback) {
  try { return callback(); }
  catch (error) { return [error.name, error.message]; }
}
const strings = ["", "中", "😀", "\ud800", " ", "e\u0301", "é", "__proto__", "\u0000", "\n"];
const outcomes = [undefined, null, "succeeded", "failed", "cancelled", "interrupted", "bad"];
const actions = ["run.input_accepted", "run.native_ended", "run.closed", "approval.requested",
  "approval.expired", "approval.resolved", "message.completed", "diagnostic", "cancel"];
let steps = 0;
for (let i = 0; i < 100; i++) {
  const logs = [previous, current].map(api => api.createCanonicalEventLog(source));
  let last;
  for (let j = 0; j < 32; j++) {
    const seq = Number(logs[0].snapshot().through) + 1;
    const type = j === 0 ? "run.input_accepted" : pick(actions);
    const frame = {
      ...source, eventVersion: 1, scope: "run", type,
      runtimeSequence: String(pick([seq, seq, seq, Math.max(1, seq - 1), seq + 1])),
      data: { requestId: pick(strings), text: pick(strings), outcome: pick(outcomes),
        cleanup: pick([undefined, "confirmed", "unconfirmed"]) },
    };
    const event = last && pick([true, false, false, false, false]) ? last : frame;
    const scope = pick(["turn", "session", "invalid"]);
    const [expected, actual] = logs.map(log => [
      attempt(() => event.type === "cancel" ? log.requestCancel(scope) : log.record(event)),
      log.snapshot(),
    ]);
    assert.deepEqual(actual, expected, "event at " + steps++);
    last = frame;
  }
}
const { transcript } = JSON.parse(readFileSync(new URL(
  "../crates/agent-kernel-host/tests/fixtures/portable-v1.json", import.meta.url), "utf8"));
let histories = 0;
for (let i = 0; i < 500; i++) {
  const rows = Array.from({ length: 1 + i % 10 }, () => ({ ...pick(transcript) }));
  const row = pick(rows);
  const key = pick(Object.keys(row));
  row[key] = pick([undefined, null, {}, pick(strings), row[key], 42, false]);
  const [expected, actual] = [previous, current].map(api =>
    attempt(() => api.portableTranscriptToHistory(rows)));
  assert.deepEqual(actual, expected, "transcript " + histories++);
}
console.log({ steps, histories });

// Keep opaque cursors from the writer. Recomputing them on both sides
// would miss a changed predicate spelling, ACL digest or page anchor.
const member = { ownerId: "owner", actorId: "me", visibleSessionIds: ["a", "b", "c"] };
const session = { ...member, sessionId: "a" };
const filter = { starred: true, archived: false, running: false, pending: false,
  groupId: "g", query: "问_!%", limit: 1 };
async function populate(store) {
  const w = store.workspace;
  await w.updateGroup(member, { groupId: "g", revision: 0, name: "组", position: 1 });
  for (const sessionId of [...member.visibleSessionIds, "hidden"]) {
    const scope = { ...member, sessionId };
    for (let i = 0; i < (sessionId === "a" ? 9 : 1); ++i) {
      const runId = sessionId + "-" + i;
      const message = role => ({ type: "message.completed", runId,
        data: { role, messageId: role + i, text: role === "user" ? "问_!%" + i : "结果 " + i } });
      const { lease } = await store.begin({ ...scope, runId, executionId: runId, epoch: "1",
        questionId: "q" + i, clientRequestId: runId, input: "private", events: [message("user")] });
      await store.finish(lease, "succeeded", [message("assistant")]);
    }
    if (sessionId !== "hidden") await w.updateSessionView(scope, {
      revision: 0, starred: true, archived: false, title: "标题 " + sessionId, groupId: "g",
    });
  }
  await w.markRead(session, { through: 3 });
  const dir = await w.listSessions(member, filter);
  const turns = await w.readTurnWindow(session, { questionId: "q4", limit: 3 });
  assert.ok(dir.nextCursor && turns.before && turns.after);
  return { cursor: dir.nextCursor, before: turns.before, after: turns.after };
}
let windows = 0;
async function browse(w, { cursor, before, after }) {
  assert.deepEqual((await w.listSessions({ ...member, visibleSessionIds: [] })).items, []);
  await assert.rejects(w.listQuestions({ ...session, visibleSessionIds: [] }), { code: "DENIED" });
  await assert.rejects(w.listSessions({ ...member, visibleSessionIds: ["a"] }, { ...filter, cursor }),
    { code: "BAD_CURSOR" });
  const pages = [
    await w.listSessions(member, filter), await w.listSessions(member, { ...filter, cursor }),
    await w.readDirectoryChanges(member, { after: 0, unread: true }),
    await w.readTurnWindow(session, { before, limit: 2 }),
    await w.readTurnWindow(session, { after, limit: 2 }),
    await w.listQuestions(session, { limit: 4, query: "问_!%" }),
  ];
  for (let i = 0; i < 9; i++) {
    for (const limit of [1, 2, 3, 4, 5, 8, 9, 10]) {
      const options = { questionId: "q" + i, limit, query: "问_!%" };
      pages.push(await w.readTurnWindow(session, options));
      pages.push(await w.listQuestions(session, options));
      windows += 2;
    }
  }
  return pages;
}

// Switch complete SDK pairs, never mixing a package with another version's Wasm.
for (const [writer, reader] of [[previous, current], [current, previous]]) {
  for (const planVersion of [1, 2]) {
    let checkpoint;
    const effects = [], queries = [];
    const plan = {
      id: "review", version: "v1", ...(planVersion === 2 && { planVersion }),
      steps: [{ id: "a" }, { id: "b", dependsOn: ["a"] }],
      run({ id }) { effects.push(id); return { status: "succeeded" }; },
    };
    await assert.rejects(writer.createWorkflow({
      ...plan,
      save(state) {
        if (checkpoint) throw Error("simulate lost callback");
        checkpoint = structuredClone(state);
      },
    }).completion, /simulate lost callback/);
    const recovered = await reader.createWorkflow({
      ...plan, resume: checkpoint, save() {},
      reconcile({ operationId }) { queries.push(operationId); return { status: "succeeded" }; },
    }).completion;
    assert.equal(recovered.status, "succeeded");
    assert.deepEqual(effects, ["a", "b"]);
    assert.deepEqual(queries, [checkpoint.steps[0].operationId]);
  }
  const dir = await mkdtemp(resolve(tmpdir(), "kernel-compat-"));
  const file = resolve(dir, "session.sqlite");
  const request = { ...source, ownerId: "owner", clientRequestId: "send", input: "hello" };
  const frame = { ...source, runtimeSequence: "1", scope: "run", eventVersion: 1,
    type: "run.closed", data: { outcome: "succeeded", cleanup: "confirmed" } };
  const close = { status: "succeeded", nativeSessionId: "native" };
  try {
    const first = await writer.openSqliteStore(file);
    let page, cursors, expected;
    try {
      const { lease } = await first.begin(request);
      await first.commit(lease, frame, [{ type: "message.completed", runId: source.runId,
        data: { role: "assistant", text: "结果", messageId: "m" } }], close);
      page = await first.history(request);
      cursors = await populate(first);
      expected = await browse(first.workspace, cursors);
    } finally { await first.close(); }
    const second = await reader.openSqliteStore(file);
    try {
      assert.deepEqual(await second.history(request), page);
      assert.deepEqual(await browse(second.workspace, cursors), expected);
      await second.workspace.rebuild(session);
      const rebuilt = await second.workspace.readTurnWindow(session, { before: cursors.before, limit: 2 });
      assert.deepEqual(rebuilt, expected[3]);
      const replay = await second.begin(request);
      assert.equal(replay.created, false);
      assert.equal(replay.status, "succeeded");
      assert.equal(await second.commit(replay.lease, frame, [], close), false);
      assert.deepEqual(await second.history(request), page);
    } finally { await second.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}
console.log("Bidirectional workflows, SQLite replay, ACLs and directory cursors passed", { windows });

// A local store comparison only. No network, provider, CLI or terminal UI.
// Alternate the order after warmup to avoid charging only one build for JIT.
if (process.argv.includes("--bench")) {
  async function sample(api) {
    const store = await api.openSqliteStore();
    try {
      const { lease } = await store.begin({
        ...source, ownerId: "o", clientRequestId: "r", input: "test",
      });
      const event = { type: "message.delta", runId: lease.runId,
        data: { role: "assistant", messageId: "m", text: "Abc问答" } };
      const start = performance.now();
      for (let i = 1; i <= 1200; i++) {
        await store.commit(lease, {
          ...lease, ...event, eventVersion: 1, scope: "run", runtimeSequence: String(i),
        }, [event]);
      }
      const elapsed = performance.now() - start;
      await store.finish(lease, "succeeded", [{
        ...event, type: "message.completed", data: { ...event.data, text: event.data.text.repeat(1200) },
      }]);
      const rebuild = performance.now();
      for (let i = 0; i < 6; i++) await store.workspace.rebuild({ ...lease, actorId: "me" });
      return [elapsed * 1000 / 1200, (performance.now() - rebuild) / 6];
    } finally { await store.close(); }
  }
  const samples = [[], []];
  for (let i = 0; i < 8; i++) {
    for (const n of i % 2 ? [0, 1] : [1, 0]) {
      const result = await sample([previous, current][n]);
      if (i) samples[n].push(result);
    }
  }
  for (const [n, rows] of samples.entries()) {
    const median = index => rows.map(row => row[index]).sort((a, b) => a - b)[3].toFixed(2);
    console.log(n ? "current" : "previous", { commitUs: median(0), rebuildMs: median(1) });
  }
}

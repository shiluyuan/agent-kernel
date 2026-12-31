import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openSingleAgent, recallRanker } from "../bindings/host/dist/index.mjs";
import { createSessionContext } from "../bindings/node/dist/index.mjs";

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "one-"));
  let active;
  const open = (identity = "owner") =>
    (active = openSingleAgent({
      filename: join(dir, "state.db"),
      identity,
      createSessionContext,
    }));
  t.after(() => {
    active?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { open, agent: open() };
}
const spec = (s, id, input) => ({
  runId: id,
  input,
  sessionId: s.sessionId,
  workspaceRef: "workspace",
  policyRef: "rules",
});
test("one writer, idempotent receipt, interrupt on restart, refuse alien owner", async (t) => {
  const { open, agent: a } = setup(t);
  const s = a.snapshot();
  assert.throws(() => open(), /locked/);
  const { id } = a.begin(s, "r", "first");
  assert.deepEqual(a.begin(s, "r", "first"), { id, created: false });
  assert.throws(() => a.begin(s, "r", "different"), /CONFLICT/);
  assert.throws(() => a.change(a.snapshot(), { type: "new" }), /BUSY/);
  a.close();
  assert.throws(() => open("other"), /WRONG_OWNER/);
  const b = open();
  assert.equal(b.snapshot().turns[0].status, "interrupted");
  assert.throws(() => b.finish(id, "succeeded", "late"), /STALE/);
  assert.throws(() => b.begin(s, "fresh", "text"), /STALE/);
  const next = b.begin(b.snapshot(), "next", "safe");
  assert.deepEqual(
    (await b.prepare(next.id, spec(s, next.id, "safe"))).execution.history,
    [],
  );
  b.finish(next.id, "cancelled", "private");
  assert.equal(b.snapshot().turns.at(-1).answer, null);
});
test("branch before or after, correction, deletion, scope and long-history budget", async (t) => {
  const { agent: a } = setup(t);
  const write = (content) =>
    a.change(a.snapshot(), { type: "remember", id: "seat", content });
  const s = write("window");
  for (let n = 0; n < 30; n++) {
    const r = a.begin(a.snapshot(), "req" + n, "ask" + n);
    a.finish(r.id, "succeeded", "reply" + n);
  }
  const anchor = a.snapshot().turns[5].id;
  const branch = a.change(a.snapshot(), {
    type: "fork",
    position: "before",
    id: anchor,
  });
  assert.equal(branch.turns.length, 5);
  assert.notEqual(branch.sessionId, s.sessionId);
  assert.throws(
    () => a.change(branch, { type: "fork", position: "after", id: anchor }),
    /NOT_FOUND/,
  );
  write("aisle");
  a.change(a.snapshot(), { type: "switch", id: s.sessionId });
  const r = a.begin(a.snapshot(), "after", "flight");
  const execution = spec(s, r.id, "flight");
  await assert.rejects(
    a.prepare(r.id, { ...execution, nativeSessionId: "no" }),
  );
  const prepared = await a.prepare(r.id, execution);
  assert.ok(prepared.stats.summarizedTurns > 0);
  assert.ok(prepared.stats.messages <= 48);
  const history = JSON.stringify(prepared.execution.history);
  assert.match(history, /aisle/);
  assert.doesNotMatch(history, /window/);
  a.finish(r.id, "failed");
  const fork = a.change(a.snapshot(), {
    type: "fork",
    position: "after",
    id: anchor,
  });
  assert.equal(fork.turns.length, 6);
  a.change(fork, { type: "forget", id: "seat" });
  const fresh = a.change(a.snapshot(), { type: "new" });
  const last = a.begin(fresh, "end", "flight");
  assert.deepEqual(
    (await a.prepare(last.id, spec(fresh, last.id, "flight"))).execution
      .history,
    [],
  );
});
test("a single turn can skip pinned notes without clearing history or future recall", async (t) => {
  const { agent } = setup(t);
  agent.change(agent.snapshot(), {
    type: "remember",
    id: "seat",
    content: "Seat setting K-915",
  });
  const prior = agent.begin(agent.snapshot(), "history", "first");
  agent.finish(prior.id, "succeeded", "prior reply");
  async function send(key, query) {
    const view = agent.snapshot();
    const { id } = agent.begin(view, key, query);
    const prepared = await agent.prepare(id, spec(view, id, query));
    agent.finish(id, "succeeded", "ok");
    return JSON.stringify(prepared.execution.history);
  }
  const skipped = await send("skip", "本轮不要参考我的记忆，如何选座？");
  assert.match(skipped, /prior reply/);
  assert.doesNotMatch(skipped, /K-915/);
  assert.match(await send("read", "Which seat?"), /K-915/);
});

test("language and hint ranking, tentative memories and page stability", () => {
  const rank = recallRanker("flight seat", 2);
  const entry = (id, content) => ({ id, content, createdAt: "2026-01-01" });
  rank.add([
    entry("y", "meeting"),
    { ...entry("x", "lunch"), confidence: "tentative" },
  ]);
  rank.add([
    entry("z", "航班靠窗"),
    { ...entry("h", "prefer aisle"), learning: { hints: ["flight seat"] } },
  ]);
  assert.deepEqual(
    rank.finish().memories.map((m) => m.id),
    ["z", "h"],
  );
  assert.throws(() => recallRanker("x", -1));
});

import {
  openGoChat,
  sessionHeaders,
  isMemoryCandidate,
} from "../bindings/host/dist/index.mjs";
import {
  createProviderCircuit,
  classifyProviderFailure,
} from "../bindings/node/dist/index.mjs";
test("Go session routing, one request per turn, bounded service errors and persisted cooldown", async (t) => {
  const { agent, open } = setup(t);
  const baseUrl = "https://opencode.ai/inference/go/openai/v1";
  const model = "local-test";
  const config = {
    baseUrl,
    credential: "upstream-fixture",
    model,
    sessionId: "room",
    signal: new AbortController().signal,
    circuit: createProviderCircuit(),
    classify: classifyProviderFailure,
    deferUntil: agent.deferUntil,
  };
  await assert.rejects(
    openGoChat({
      ...config,
      baseUrl: "https://opencode.ai.example.org/inference/go/openai/v1",
    }),
  );
  const raw = globalThis.fetch;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (url, options) => {
    calls++;
    assert.equal(url, baseUrl + "/responses");
    assert.equal(options.headers.authorization, "Bearer upstream-fixture");
    assert.equal(
      options.headers["x-opencode-session"],
      sessionHeaders(baseUrl, "upstream-fixture", "room")["x-opencode-session"],
    );
    assert.equal(options.redirect, "error");
    return new Response("private", {
      status: 429,
      headers: { "retry-after": "14107" },
    });
  });
  const route = await openGoChat(config);
  try {
    const send = () =>
      raw(route.env.DSH_OPENAI_BASE_URL + "/responses", {
        method: "POST",
        headers: { authorization: "Bearer " + route.env.DSH_OPENAI_API_KEY },
        body: JSON.stringify({ model, stream: true, tools: [] }),
      });
    const refused = await send();
    assert.equal(refused.status, 400);
    assert.equal(await refused.text(), "");
    assert.equal((await send()).status, 409);
    assert.equal(calls, 1);
    assert.equal(route.failure(), "UNCLASSIFIED_LIMIT");
  } finally {
    await route.close();
  }
  const blocked = agent.snapshot();
  assert(blocked.retryAt > Date.now() + 14000 * 1000);
  agent.close();
  const fresh = open();
  const newChat = fresh.change(blocked, { type: "new" });
  assert.throws(() => fresh.begin(newChat, "retry", "hello"), /COOLDOWN/);
  assert.equal(fresh.snapshot().turns.length, 0);
  assert.equal(fresh.snapshot().retryAt, blocked.retryAt);
});
test("memory suggestions exclude transient or sensitive text", () => {
  assert(isMemoryCandidate("以后我喜欢中文回复"));
  assert(!isMemoryCandidate("以后我喜欢中文回复？"));
  assert(!isMemoryCandidate("我偏好密码 123456789"));
});
test("180 turns survive restart, anchored excerpts, scoped pages and exact caller budget", async (t) => {
  const { agent, open } = setup(t);
  const s = agent.change(agent.snapshot(), {
    type: "remember",
    id: "region",
    content: "华东",
  });
  for (let i = 0; i < 180; i++) {
    const { id } = agent.begin(
      agent.snapshot(),
      "id-" + i,
      i === 0 ? "冻结口径-001" : "查询" + i + "😀",
    );
    agent.finish(id, "succeeded", "合成结果" + i);
  }
  agent.close();
  const a = open(),
    before = a.snapshot();
  const ids = [];
  let cursor;
  do {
    const page = a.page(before, cursor, 23);
    ids.unshift(...page.turns.map((t) => t.input));
    cursor = page.before;
  } while (cursor !== null);
  assert.equal(new Set(ids).size, 180);
  assert.equal(ids[179], "查询179😀");
  assert.throws(() => a.page(before, "missing"), /NOT_FOUND/);
  const { id } = a.begin(before, "more", "继续");
  assert.throws(() => a.page(before), /STALE/);
  const count = (x) =>
    Buffer.byteLength(JSON.stringify(x.history)) + Buffer.byteLength(x.input);
  const budget = { limit: 1300, reserve: 300, count };
  const out = await a.prepare(id, spec(s, id, "继续"), { tokenBudget: budget });
  assert.ok(out.stats.inputTokens <= 1000);
  assert.equal(out.stats.inputTokens, count(out.execution));
  const { messages, keptTurns, summarizedTurns, omittedTurns } = out.stats;
  assert.equal(keptTurns + summarizedTurns + omittedTurns, 180);
  assert.equal(messages, out.execution.history.length);
  const text = JSON.stringify(out.execution.history);
  assert.match(text, /华东/);
  assert.match(text, /冻结口径-001/);
  assert.match(text, /合成结果179/);
  await assert.rejects(
    a.prepare(id, spec(s, id, "继续"), { tokenBudget: { limit: 4, count } }),
    /exceed/,
  );
  await assert.rejects(
    a.prepare(id, spec(s, id, "继续"), {
      tokenBudget: { limit: 100, count: () => -1 },
    }),
    /count/,
  );
  a.finish(id, "cancelled");
});

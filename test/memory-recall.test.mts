import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  recallTerms,
  explainRecall,
  skipSavedMemories,
  recallRanker,
  isMemoryCandidate,
  memoryBank,
  openAgentTurns,
  TurnConflict,
} from "../bindings/host/dist/index.mjs";

const row = (id, content, hints = []) => ({
  id,
  content,
  createdAt: "2026-01-01",
  learning: { hints },
});

test("term limits reject partial indexes and scores but ignore repetitions", () => {
  const full = Array.from({ length: 32_768 }, (_, i) => "x" + i).join(" ");
  const dense = full + " novel";
  const overflow = { name: "RangeError", message: /32768 unique terms per text/ };
  assert.throws(() => recallTerms(dense), overflow);
  assert.throws(() => explainRecall("x0", row("a", dense)), overflow);
  assert.throws(() => explainRecall("x0", row("a", "x0", [dense])), overflow);
  assert.equal(recallTerms(full + " x0 x1").size, 32_768);
  assert.equal(explainRecall("x0", row("a", "x0")).method, "keyword");
});

test("a rejected page of hints leaves the prior ranking intact", () => {
  const ranker = recallRanker("ticket", 3);
  const first = row("a", "ticket");
  const dense = row("b", "ticket", Array(16_385).fill("x"));
  ranker.add([first]);
  const previous = ranker.finish();
  assert.throws(() => ranker.add([row("c", "ticket"), dense]), {
    name: "RangeError",
    message: /16384 hints per memory/,
  });
  assert.deepEqual(ranker.finish(), previous);
});

test("cross-language evidence and ranking agree without exposing terms, examples or vectors", () => {
  const query = "Review the spreadsheet before release";
  const first = row("a", "上线之前走查工作簿");
  const other = row("b", "个人的另一条习惯", [query]);
  const extra = row("c", "和工作无关的普通项目");
  const ranker = recallRanker(query, 5);
  ranker.add([other]);
  ranker.add([extra, first]);
  const { memories, relevance } = ranker.finish();
  assert.deepEqual(memories, [first, other]);
  assert.deepEqual(explainRecall(query, first), {
    score: relevance.get("a"),
    method: "concept",
  });
  assert.deepEqual(explainRecall(query, other), {
    score: relevance.get("b"),
    method: "hint",
  });
  assert.equal(explainRecall(query, extra), undefined);
  assert.deepEqual(explainRecall(query, extra, { similarity: () => 0.94 }), {
    score: 0.94,
    method: "embedding",
  });
  assert.equal(
    explainRecall("K-ART23", row("d", "k-art23"))?.method,
    "keyword",
  );
  assert.equal(
    explainRecall(
      "订机票如何选座",
      row("e", "I prefer an aisle seat on flights."),
    )?.method,
    "concept",
  );
  assert.equal(
    explainRecall("订机票如何选座", row("f", "I like short meetings.")),
    undefined,
  );
  assert.equal(explainRecall(query, { ...first, enabled: false }), undefined);
  assert.equal(
    explainRecall(
      query,
      { ...first, expiresAt: "2025-01-01" },
      { now: Date.UTC(2026, 0) },
    ),
    undefined,
  );
  assert.equal(recallTerms("ＸＬＳＸ").get("#spreadsheet"), 3);
  assert.equal(recallTerms("工作簿").get("#spreadsheet"), 3);
});

test("one-turn opt-outs and authentication strings never become suggestions", () => {
  for (const query of [
    "这次不要参考我之前的记忆",
    "忽略我的长期记忆",
    "不用已保存的偏好",
    "Don’t use my saved memories",
    "Do not read prior preferences",
    "without using stored memory",
  ]) {
    assert.equal(skipSavedMemories(query), true);
    assert.equal(isMemoryCandidate(query, true), false);
  }
  assert.equal(skipSavedMemories("回顾我的偏好"), false);
  for (const token of [
    "sk" + "-test",
    "oc" + "_" + "sk" + "_" + "demo",
    "ghp" + "_" + "sample",
    "ｓｋ" + "－demo",
  ]) {
    assert(!isMemoryCandidate("以后请记住编号 " + token));
  }
});

test("a correction awaiting embeddings cannot resurrect an expired fact or win over a later forget", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "memory-async-"));
  const store = openAgentTurns({
    filename: join(directory, "turns.sqlite"),
    key: randomBytes(32),
    authorize: () => true,
    validate: () => true,
    validateState: () => true,
  });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const scope = {
    ownerId: "a",
    agentId: "b",
    threadId: "c",
    provider: "local",
  };
  let now = 1000,
    issued = 0;
  const options = {
    now: () => now,
    embedding: {
      model: "local",
      embed: async () => {
        issued++;
        return [1, 0];
      },
    },
  };
  const bank = memoryBank(store, scope, options);
  const remember = {
    key: "flight",
    action: "remember",
    content: "prefer aisle",
  };
  const correct = { ...remember, action: "correct", content: "prefer window" };
  await bank.change(0, {
    ...remember,
    expiresAt: new Date(2000).toISOString(),
  });
  assert.deepEqual(await bank.recall("do not use saved memories"), []);
  assert.equal(issued, 1);
  const late = bank.change(1, correct);
  now = 2100;
  await assert.rejects(late, TurnConflict);
  assert.deepEqual(bank.list(), { revision: 1, items: [] });
  await bank.change(1, remember);
  const pending = bank.recall("travel");
  await bank.change(2, { key: "flight", action: "forget" });
  await assert.rejects(pending, TurnConflict);
  assert.deepEqual(bank.list(), { revision: 3, items: [] });
});

test("Rust top-k is stable across pages, interleaved rankers and memory growth", () => {
  const memories = Array.from({ length: 1024 }, (_, i) =>
    ({ ...row(String(i).padStart(4, "0"), "plain"), learning: undefined }));
  const byId = { similarity: (m) => Number(m.id) % 2 ? 0.8 : 0.7 };
  const expected = ["1019", "1021", "1023"];
  const a = recallRanker("unrelated", 3, byId), b = recallRanker("plain", 1);
  a.add(memories.slice(0, 1000));
  b.add(memories.slice(0, 12));
  a.add(memories.slice(1000).reverse());
  assert.deepEqual(a.finish().memories.map(m => m.id), expected);
  assert.deepEqual(b.finish().memories.map(m => m.id), ["0011"]);
  const c = recallRanker("unrelated", 0);
  c.add(memories.slice(0, 1));
  assert.deepEqual(c.finish().memories, []);
});

test("expired and disabled memories never reach the embedding provider", () => {
  let called = 0;
  const r = recallRanker("pinned", 1, { now: 1000, similarity() { called++; return 1; } });
  r.add([{ ...row("a", "pinned"), enabled: false }, { ...row("b", "pinned"), expiresAt: new Date(1000).toISOString() }]);
  assert.equal(called, 0);
  assert.deepEqual(r.finish().memories, []);
});

test("invalid candidate lengths short-circuit text processing", () => {
  for (const size of [4, 513, 8000]) {
    const value = new String("字".repeat(size));
    value.normalize = () => assert.fail("normalized excluded content");
    assert.equal(isMemoryCandidate(value, true), false);
  }
});

test("blocked memories are neither read nor serialized into recall decisions", () => {
  const ranker = recallRanker("flight", 2, { now: 1000 });
  const blocked = {
    get content() { assert.fail("read blocked content"); },
    get learning() { assert.fail("read blocked hints"); },
    toJSON() { assert.fail("serialized host record"); },
  };
  const valid = { ...row("ok", "航班"), toJSON: blocked.toJSON };
  ranker.add([
    Object.assign(Object.create(blocked), { enabled: false }),
    Object.assign(Object.create(blocked), { expiresAt: "invalid" }),
    valid,
  ]);
  assert.deepEqual(ranker.finish().memories, [valid]);
});

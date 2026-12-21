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
} from "../bindings/host/index.mjs";

const row = (id, content, hints = []) => ({
  id,
  content,
  createdAt: "2026-01-01",
  learning: { hints },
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

import test from "node:test";
import assert from "node:assert/strict";
import {
  summarizeUserContext,
  userContextChanges,
} from "../bindings/node/index.mjs";

const user = (id, text) => ({ id, kind: "user", text });

test("index changes agree with the live digest across arbitrary batch boundaries", () => {
  const sources = [
    user("a", "🌙 前言。   输出格式为 TXT。  验收编号为 A。\n待办：检查。"),
    user("b", "输出格式改为 DOC。输出格式改为 PDF。"),
    user("c", "撤回验收编号。已完成：检查。"),
    user("d", "  1. Project code: X.\n   I prefer tea.  "),
    user("e", "Update the project code to Y.\nI prefer tea."),
    user("f", "更正：输出格式改为 CSV。  主题为蓝色。"),
    user("g", "请撤回主题。\nForget the project code."),
  ];
  const index = new Map();
  for (const [i, source] of sources.entries()) {
    const batch = sources.slice(0, i + 1);
    for (const op of userContextChanges({ sources: [source] })) {
      if (op.action === "remove") index.delete(op.key);
      else index.set(op.key, op);
    }
    const resolved = batch.flatMap(({ id, text }) => {
      const clauses = [...index.values()]
        .filter((item) => item.id === id)
        .sort((a, b) => a.start - b.start);
      if (!clauses.length) return [];
      return [[id, clauses.map((c) => text.slice(c.start, c.end)).join("\n")]];
    });
    assert.deepEqual(
      resolved,
      summarizeUserContext({ sources: batch }).highlights.map(
        ({ id, text }) => [id, text],
      ),
    );
  }
});

test("ignores other roles, unauthorized users, quoted text, questions and code", () => {
  const sources = [
    user("a", "主题为蓝色。"),
    user("b", "> 主题改为红色。\n~~~\n撤回主题。\n~~~\n主题改为绿色？"),
    { ...user("c", "撤回主题。"), kind: "assistant" },
    user("d", "撤回主题。"),
  ];
  const changes = userContextChanges({
    sources,
    authorizedIds: ["a", "b", "c"],
  });
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0], {
    id: "a",
    key: "field:主题",
    action: "set",
    category: "decision",
    start: 0,
    end: 6,
  });
  assert.throws(
    () => userContextChanges({ sources: [sources[0], sources[0]] }),
    /Duplicate/,
  );
  assert.throws(
    () => userContextChanges({ sources: [user("x", "\ud800")] }),
    TypeError,
  );
});

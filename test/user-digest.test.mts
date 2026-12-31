import test from "node:test";
import assert from "node:assert/strict";
import { summarizeUserContext } from "../bindings/node/dist/index.mjs";

const user = (id, text) => ({ id, kind: "user", text });
const update = (previous, ...sources) =>
  summarizeUserContext({
    previous,
    sources,
    authorizedIds: [...new Set([...previous, ...sources].map((r) => r.id))],
  });

test("incremental, scoped corrections preserve unrelated sentences and stable message IDs", () => {
  const first = user(
    "a",
    "只是背景。验收编号必须为 OLD。输出格式为 CSV。待办：检查 A。",
  );
  const other = user("b", "原型验收编号必须为 OTHER。");
  const correction = user("c", "请把验收编号改为 NEW。");
  const done = user("d", "已完成：检查 A。");
  const withdrawn = user("e", "撤回关于输出格式的要求。");
  const { highlights, edits } = summarizeUserContext({
    sources: [first, other, correction, done],
  });
  assert.deepEqual(edits, [{ id: "a", text: "只是背景。输出格式为 CSV。" }]);
  assert.equal(first.text.includes("OLD"), true);
  assert.deepEqual(highlights, [
    { ...user("a", "输出格式为 CSV。"), category: "decision" },
    { ...other, category: "decision" },
    { ...correction, category: "decision" },
  ]);
  const initial = summarizeUserContext({ sources: [first, other] }).highlights;
  assert.deepEqual(update(initial, correction, done).highlights, highlights);
  assert.deepEqual(
    update(highlights, withdrawn).highlights,
    highlights.slice(1),
  );
  assert.deepEqual(
    update(highlights, user("a", "新消息")).highlights,
    highlights.slice(1),
  );
});

test("questions, ambiguous changes, unauthorized sources and assistant text cannot revoke a constraint", () => {
  const original = user("a", "验收编号为 R5。");
  const sources = [
    original,
    user("b", "验收编号改为 R6？"),
    user("c", "改为 R7。"),
    { ...user("d", "撤回验收编号。"), kind: "assistant" },
    user("secret", "验收编号改为 R8。"),
  ];
  const { highlights, edits } = summarizeUserContext({
    sources,
    authorizedIds: ["a", "b", "c", "d"],
  });
  assert.deepEqual(edits, []);
  assert.deepEqual(
    highlights.map((item) => item.id),
    ["a", "c"],
  );
  assert.throws(
    () => summarizeUserContext({ previous: highlights, sources: [] }),
    /Reauthorize/,
  );
  assert.deepEqual(
    summarizeUserContext({
      previous: highlights,
      sources: [],
      authorizedIds: [],
    }),
    { highlights: [], edits: [] },
  );
  assert.throws(
    () => summarizeUserContext({ sources: [original, original] }),
    /Duplicate/,
  );
  assert.throws(
    () => summarizeUserContext({ sources, maxItems: -1 }),
    RangeError,
  );
});

test("one long turn keeps several user statements and only the latest value for each field", () => {
  const a = user(
    "m",
    "输出格式为 PDF；输出格式改为 CSV。待办：读第 2 页。完成待办：读第 2 页。订单编号为 3.141。",
  );
  const { highlights, edits } = summarizeUserContext({ sources: [a] });
  assert.deepEqual(highlights, [
    {
      ...a,
      text: "输出格式改为 CSV。\n订单编号为 3.141。",
      category: "decision",
    },
  ]);
  assert.deepEqual(edits, [
    {
      id: "m",
      text: "输出格式改为 CSV。完成待办：读第 2 页。订单编号为 3.141。",
    },
  ]);
  assert.equal(
    summarizeUserContext({ sources: [a], maxItems: 0 }).highlights.length,
    0,
  );
});

test("a flood of later instructions cannot crowd out the early constraint, open task or explicit correction", () => {
  const lines = Array.from({ length: 170 }, (_, i) =>
    user(String(i), "必须检查第 " + i + " 条。"),
  );
  const messages = [
    user("d", "必须保留原始金额。"),
    user("t", "待办：核对税号。"),
    user("p", "我喜欢紧凑界面。"),
    ...lines.slice(0, 60),
    user("change", "单位改为元。"),
    ...lines.slice(60),
  ];
  let previous = [];
  for (const message of messages)
    previous = update(previous, message).highlights;
  assert.deepEqual(
    previous,
    summarizeUserContext({ sources: messages }).highlights,
  );
  assert.equal(previous.length, 24);
  assert.deepEqual(
    previous.slice(0, 3).map((h) => h.id),
    ["d", "t", "p"],
  );
  assert.ok(previous.some((h) => h.id === "change"));
  assert.equal(previous.at(-1).id, "169");
});

test("numbered corrections, English labels and independent pending items survive page boundaries", () => {
  const first = [
    user("a", "- 验收编号为 OLD。金额单位为万元。"),
    user("b", "The release code is OLD. Output format: CSV."),
    user("c", "TODO: run checks."),
  ];
  const later = [
    user("d", "1. 更正：验收编号为 NEW。"),
    user("e", "Please change the release code to R2.1.3."),
    user("f", "Done: run checks."),
    user("g", "Withdraw the output format."),
  ];
  const previous = summarizeUserContext({ sources: first }).highlights;
  const updated = update(previous, ...later).highlights;
  assert.deepEqual(
    updated,
    summarizeUserContext({ sources: first.concat(later) }).highlights,
  );
  assert.deepEqual(
    updated.map((r) => r.text),
    [
      "金额单位为万元。",
      "1. 更正：验收编号为 NEW。",
      "Please change the release code to R2.1.3.",
    ],
  );
});

test("questions, quoted requirements and sample code cannot replace real commitments", () => {
  const baseline = user("a", "Release code: REAL. 金额单位为万元。");
  const sample = user(
    "b",
    [
      "> 这是示例。金额单位改为元。",
      "~~~text",
      "Withdraw the release code.",
      "取消金额单位。",
      "~~~",
      "Change the release code to FAKE?",
      "TODO: check report.",
    ].join("\n"),
  );
  const result = summarizeUserContext({ sources: [baseline, sample] });
  assert.equal(
    result.highlights[0].text,
    "Release code: REAL.\n金额单位为万元。",
  );
  assert.equal(result.highlights[1].text, "TODO: check report.");
  assert.deepEqual(result.edits, []);
});

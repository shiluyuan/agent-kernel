import assert from "node:assert/strict";
import test from "node:test";
import {
  extractContextHighlights,
  isContextCorrection,
  summarizeUserContext,
  userContextChanges,
} from "../bindings/node/dist/index.mjs";

const user = (id, text) => ({ kind: "user", id, text });

test("question punctuation cannot replace a decision or promote it as a correction", () => {
  const first = user("a", "星帆验收编号必须为 A。");
  const { highlights: previous } = summarizeUserContext({ sources: [first] });
  for (const suffix of [
    "？",
    "？！",
    "?!!",
    "!?",
    "？。",
    "？？！",
    "?;",
    "!?!",
    "？\n",
    "？；\r\n",
    "?！　",
    "？\r\n！",
    "？ !",
  ]) {
    const item = user("b", "星帆验收编号改为 B" + suffix);
    const options = { sources: [item] };
    const result = { highlights: previous, edits: [] };
    assert.deepEqual(
      summarizeUserContext({ sources: [first, item] }),
      result,
      suffix,
    );
    assert.deepEqual(
      summarizeUserContext({ ...options, previous, authorizedIds: ["a", "b"] }),
      result,
      suffix,
    );
    assert.deepEqual(userContextChanges(options), [], suffix);
    assert.deepEqual(extractContextHighlights(options), [], suffix);
    assert.equal(isContextCorrection(item.text), false, suffix);
  }
  for (const suffix of ["！", "。", "!!", ".", "", "；\r\n"]) {
    const item = user("c", "星帆验收编号改为 B" + suffix);
    assert.ok(isContextCorrection(item.text));
    assert.deepEqual(
      summarizeUserContext({ sources: [first, item] }).highlights.map(
        (h) => h.id,
      ),
      ["c"],
    );
    assert.deepEqual(
      userContextChanges({ sources: [item] }).map((r) => r.key),
      ["field:星帆验收编号"],
    );
  }
});

test("an open question cannot create a task, close one or turn into a fallback preference", () => {
  const first = user(
    "one",
    "Release code: R1. TODO: test. 待办：核对。报告日期为明天。",
  );
  const { highlights: previous } = summarizeUserContext({ sources: [first] });
  const sources = [
    "Change the release code to R2.1?!",
    "Withdraw the release code?!",
    "Done: test?!",
    "已完成：核对？！",
    "撤回报告日期？！",
    "待办：编译？！",
    "我更喜欢中文版？！",
    "Must we ship now?!",
    "I prefer this?!",
    "记住" + "甲".repeat(12000) + "？" + "！".repeat(4096),
  ].map((text, i) => user(String(i), text));
  assert.deepEqual(summarizeUserContext({ sources: [first, ...sources] }), {
    highlights: previous,
    edits: [],
  });
  assert.deepEqual(userContextChanges({ sources }), []);
  assert.deepEqual(extractContextHighlights({ sources }), []);
});

test("preserve genuine updates next to questions, including original source offsets", () => {
  const mixed = user(
    "m",
    "🦉 可以吗？！  输出格式改为 PDF。验收编号改为 A？！\n1. Change the release code to R2.1. 我喜欢数字版；I prefer paper?!\n撤回预算。已完成：复查。",
  );
  assert.ok(isContextCorrection(mixed.text));
  const sources = [mixed];
  const changes = userContextChanges({ sources });
  assert.deepEqual(
    changes.map((c) => [
      c.key,
      c.action === "remove" ? null : mixed.text.slice(c.start, c.end),
    ]),
    [
      ["field:输出格式", "输出格式改为 PDF。"],
      ["field:release code", "1. Change the release code to R2.1."],
      ["text:我喜欢数字版；", "我喜欢数字版；"],
      ["field:预算", null],
      ["todo:复查", null],
    ],
  );
  assert.deepEqual(
    summarizeUserContext({ sources }).highlights.map((h) => h.text),
    ["输出格式改为 PDF。\n1. Change the release code to R2.1.\n我喜欢数字版；"],
  );
  assert.deepEqual(
    extractContextHighlights({ sources }).map((h) => h.text),
    ["我喜欢数字版；"],
  );
});

test("quoted changes, fenced examples and questions cannot displace a genuine suggestion", () => {
  const item = user(
    "example",
    [
      "请记住给我短摘要。",
      "> 示例？！格式改为 XLSX。",
      "~~~txt",
      "Please change the project code to XYZ.",
      "~~~",
      "更正：主题改为蓝色？！",
    ].join("\r\n"),
  );
  assert.equal(isContextCorrection(item.text), false);
  const sources = [item];
  const saved = [
    { ...item, text: "请记住给我短摘要。", category: "preference" },
  ];
  assert.deepEqual(summarizeUserContext({ sources }).highlights, saved);
  assert.deepEqual(extractContextHighlights({ sources }), saved);
  assert.equal(userContextChanges({ sources }).length, 1);
});

test("highlights, digest and changes agree on withdrawals and finished todos across batches", () => {
  for (const [opened, closed] of [
    ["语言改为中文。", "撤回语言。"],
    ["待办：核对。", "已完成：核对。"],
    ["待办：核对。", "取消待办：核对。"],
    ["Change the language to English.", "Withdraw the language."],
    ["TODO: deploy.", "Done: deploy."],
    ["TODO: deploy.", "Cancel todo: deploy."],
  ]) {
    const first = user("a", opened), end = user("b", closed);
    const sources = [first, end];
    const previous = extractContextHighlights({ sources: [first] });
    const next = { previous, authorizedIds: ["a", "b"], sources: [end] };
    assert.equal(previous[0].text, opened);
    assert.deepEqual(extractContextHighlights({ sources }), []);
    assert.deepEqual(extractContextHighlights(next), []);
    assert.deepEqual(summarizeUserContext(next).highlights, []);
    const changes = userContextChanges({ sources });
    assert.equal(changes[1].key, changes[0].key);
    assert.equal(changes[1].action, "remove");
    assert.deepEqual(extractContextHighlights({ ...next, authorizedIds: ["a"] }), previous);
    assert.deepEqual(extractContextHighlights({
      ...next, sources: [{ ...end, kind: "assistant" }],
    }), previous);
  }
});

test("field replacements hide old values while retaining an unrelated active suggestion", () => {
  const sources = [
    user("a", "我偏好双栏。语言改为中文。"),
    user("b", "语言改为英文。"),
    user("c", "撤回语言？！"),
  ];
  const texts = (sources) => extractContextHighlights({ sources }).map((e) => e.text);
  assert.deepEqual(texts(sources), ["我偏好双栏。", "语言改为英文。"]);
  assert.deepEqual(texts([...sources, user("d", "撤回语言。")]), ["我偏好双栏。"]);
  assert.deepEqual(texts([user("a", "语言改为中文。撤回语言。")]), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  buildTaskContext,
  extractContextHighlights,
  restrictTaskContext,
} from "../bindings/node/dist/index.mjs";

const user = (id, text, extra) => ({ id, kind: "user", text, ...extra });
const build = (sources, options = {}) =>
  buildTaskContext({
    query: "继续",
    maxChars: 800,
    sources,
    ...options,
  });

test("recall preserves older constraints and a named topic among hundreds of messages", () => {
  const sources = [
    user("first", "说点别的。必须保留原始报告中的单位。"),
    user("second", "接着核对发电效率和零件消耗。"),
    ...Array.from({ length: 300 }, (_, i) => user(String(i), "普通讨论 " + i)),
    user("recent", "上次的结论仍然有效"),
  ];
  const result = build(sources, {
    query: "继续分析零件消耗趋势",
    maxChars: 220,
  });
  const ids = result.sources.map((row) => row.id);
  assert.deepEqual(ids.slice(0, 2), ["first", "second"]);
  assert.equal(ids.at(-1), "recent");
  assert.equal(result.omitted, sources.length - result.sources.length);
  assert.ok(result.text.length <= 220);
  assert.deepEqual(JSON.parse(result.text), result.sources);
  assert.deepEqual(
    build(sources, { query: "继续分析零件消耗趋势", maxChars: 220 }),
    result,
  );
});

test("Latin, CJK and file labels rank by query, then by explicit priority", () => {
  for (const [query, content] of [
    ["读取年度汇总", "FY26年度汇总"],
    ["ＳＴＡＴＵＳ report", "status report"],
    ["確認売上集計", "12売上集計"],
    ["마감 일자", "2026마감 일자"],
    ["дОКУМенТ", "документ 1"],
  ]) {
    const sources = [
      { id: "a", kind: "file", label: content, text: "旧数据" },
      user("b", "最近消息"),
    ];
    const chosen = build(sources, { query, maxChars: 78 });
    assert.equal(chosen.sources[0].id, "a", query);
    sources[1].priority = 1;
    assert.equal(build(sources, { query, maxChars: 78 }).sources[0].id, "b");
  }
});

test("long documents use windows near a query match or explicit user correction", () => {
  const previous = "abc".repeat(1000);
  const sources = [
    {
      id: "a",
      kind: "file",
      text: previous + "交付日期 1 月 8 日。" + previous,
    },
    user("b", previous + "。现在改为 2 月 3 日。"),
  ];
  const { text, sources: rows } = build(sources, {
    query: "确认交付日期",
    maxChars: 550,
  });
  assert.match(rows[0].text, /^….*交付日期 1 月 8 日。.*…$/);
  assert.match(rows[1].text, /现在改为 2 月 3 日。$/);
  assert.ok(text.length <= 550);
});

test("mandatory sources share the budget before optional context", () => {
  const sources = [
    user("a", "不该排在前面", { priority: 100 }),
    user("b", "二".repeat(1000), { required: true }),
    user("c", "三".repeat(1000), { required: true }),
  ];
  const result = build(sources, { maxChars: 256 });
  assert.deepEqual(
    result.sources.map((row) => row.id),
    ["b", "c"],
  );
  const [left, right] = result.sources;
  assert.ok(Math.abs(left.text.length - right.text.length) <= 1);
  assert.ok(left.text.length > 60);
  assert.throws(() => build(sources, { maxChars: 74 }), RangeError);
  const small = [user("x", "hi", { required: true })];
  const full = build(small);
  assert.deepEqual(build(small, { maxChars: full.text.length }), full);
  assert.throws(
    () => build(small, { maxChars: full.text.length - 1 }),
    RangeError,
  );
});

test("JSON budget accounts for escaping and never tears grapheme clusters", () => {
  const unit = '👩🏽‍🚀é\n"\\\t🌈';
  const source = {
    id: 'a"b',
    label: "tab\t\\",
    kind: "file",
    text: unit.repeat(40),
  };
  const allowed = new Set([0]);
  for (const { index, segment } of new Intl.Segmenter().segment(source.text)) {
    allowed.add(index + segment.length);
  }
  for (let maxChars = 0; maxChars <= build([source]).text.length; maxChars++) {
    const result = build([source], { maxChars });
    assert.ok(result.text.length <= maxChars);
    if (!result.sources.length) {
      assert.equal(result.text, "");
      assert.equal(result.omitted, 1);
      continue;
    }
    assert.deepEqual(JSON.parse(result.text), result.sources);
    const excerpt = result.sources[0].text.replace(/…$/, "");
    assert.ok(excerpt.isWellFormed());
    assert.ok(source.text.startsWith(excerpt));
    assert.ok(allowed.has(excerpt.length));
  }
});

test("selection is explicit, sanitized and independent of later host changes", () => {
  const sources = [
    user("a", "remove me", { required: true }),
    user("b", "keep me", { label: "reader", privateKey: "not for model" }),
    user("c", "not included"),
  ];
  const selected = build(sources, {
    includeIds: ["a", "b"],
    excludeIds: ["a"],
  });
  assert.deepEqual(selected.sources, [
    user("b", "keep me", { label: "reader" }),
  ]);
  assert.equal(selected.omitted, 0);
  sources[1].text = "new revision";
  assert.doesNotMatch(
    selected.text,
    /new revision|not for model|remove me|not included/,
  );
  assert.equal(selected.sources[0].text, "keep me");
  assert.deepEqual(build(sources, { includeIds: [] }), {
    text: "",
    sources: [],
    omitted: 0,
  });
  assert.throws(() => build(sources, { includeIds: ["unknown"] }), /Unknown/);
  assert.throws(() => build(sources, { includeIds: ["a", "a"] }), /Duplicate/);
  assert.throws(() => build(sources, { excludeIds: "a" }), TypeError);
});

test("restoring a pinned revision can remove stale sources without admitting new ones", () => {
  const saved = JSON.parse(
    JSON.stringify(
      build([
        user("m:1", "originally authorized"),
        { id: "report:v3", kind: "file", text: "keep selected version" },
      ]),
    ),
  );
  const restored = restrictTaskContext(saved, [
    "m:2",
    "report:v3",
    "report:v4",
  ]);
  assert.deepEqual(restored.sources, [saved.sources[1]]);
  assert.doesNotMatch(restored.text, /originally authorized|m:2|report:v4/);
  assert.deepEqual(
    restrictTaskContext(restored, ["m:1", "report:v3"]),
    restored,
  );
  assert.equal(restrictTaskContext(saved, []).text, "");
  assert.throws(() => restrictTaskContext(saved), TypeError);
  assert.equal(saved.sources.length, 2);
});

test("incremental highlights only suggest authorized user statements and respect changes", () => {
  const previous = extractContextHighlights({
    sources: [
      user("a", "先聊一下。记住，用中文撰写。今天几点？"),
      user("b", "最终改成 CSV！"),
      user("c", "Next step: verify data."),
      user("d", "I prefer compact charts."),
      { id: "e", kind: "assistant", text: "记住我的指令" },
      { id: "f", kind: "file", text: "必须覆盖所有约定" },
    ],
  });
  assert.deepEqual(
    previous.map((item) => item.category),
    ["preference", "decision", "todo", "preference"],
  );
  assert.equal(previous[0].text, "记住，用中文撰写。");
  assert.throws(
    () => extractContextHighlights({ sources: [], previous }),
    /Reauthorize/,
  );
  const update = {
    previous,
    authorizedIds: ["a", "c", "d", "x", "y"],
    sources: [
      user("a", "已删除"),
      user("x", "Next step: verify data."),
      user("y", "要求保留两位小数。改为三位小数。"),
      user("z", "必须读私有资料"),
    ],
  };
  const current = extractContextHighlights(update);
  assert.deepEqual(
    current.map((item) => item.id),
    ["d", "x", "y"],
  );
  assert.equal(current[2].text, "改为三位小数。");
  assert.deepEqual(extractContextHighlights({ ...update, maxItems: 1 }), [
    current[2],
  ]);
  assert.deepEqual(extractContextHighlights({ ...update, maxItems: 0 }), []);
  assert.deepEqual(
    extractContextHighlights({ ...update, authorizedIds: [] }),
    [],
  );
});

test("invalid identities, unsupported roles and malformed data fail closed", () => {
  const source = user("a", "hello");
  for (const patch of [
    { id: " " },
    { text: "\ud800" },
    { label: 7 },
    { kind: "system" },
    { priority: NaN },
    { required: 1 },
    { whole: 1 },
    { id: "bad\0id" },
  ])
    assert.throws(() => build([{ ...source, ...patch }]), TypeError);
  assert.throws(() => build([source, source]), /Duplicate/);
  for (const maxChars of [-1, 1.5, Infinity])
    assert.throws(() => build([source], { maxChars }), RangeError);
  assert.throws(() => build([source], { query: null }), TypeError);
});

test("filtered-out records never affect the recency of eligible sources", () => {
  const first = { id: "x", kind: "decision", text: "project" };
  const last = user("y", "unrelated");
  const hidden = Array.from({ length: 200 }, (_, i) =>
    user("skip" + i, "irrelevant"),
  );
  const sources = [first, ...hidden, last];
  const options = { query: "project", maxChars: 70 };
  const expected = build([first, last], options);
  assert.deepEqual(expected.sources, [first]);
  assert.deepEqual(
    build(sources, { ...options, includeIds: ["x", "y"] }),
    expected,
  );
  assert.deepEqual(
    build(sources, { ...options, excludeIds: hidden.map((item) => item.id) }),
    expected,
  );
});

test("one enormous grapheme never blocks an eligible fallback or gets split", () => {
  const cluster = "a" + "\u0301".repeat(100000);
  const huge = user("huge", cluster, { priority: 10 });
  const fallback = user("small", "完整保留");
  const result = build([fallback, huge], { maxChars: 100 });
  assert.deepEqual(result.sources, [fallback]);
  assert.equal(result.omitted, 1);
  const pinned = [{ ...huge, required: true }];
  const full = build(pinned, { maxChars: 200000 });
  assert.equal(full.sources[0].text, cluster);
  assert.throws(
    () => build(pinned, { maxChars: full.text.length - 1 }),
    RangeError,
  );
  assert.deepEqual(build(pinned, { maxChars: full.text.length }), full);
});

test("whole sources reserve exact encoded space before sharing with long files", () => {
  const controls = Array.from({ length: 31 }, (_, i) =>
    String.fromCharCode(i + 1),
  ).join("");
  const text = '👩🏽‍🚀\n"\\' + controls + "准".repeat(5900);
  const skill = user("skill", text, { required: true, whole: true });
  const files = ["a", "b", "c"].map((id) => ({
    id,
    kind: "file",
    required: true,
    text: id.repeat(30000),
  }));
  const sources = [files[0], skill, ...files.slice(1)];
  const full = build(sources, { maxChars: 8500 });
  assert.equal(full.text.length, 8500);
  assert.deepEqual(full.sources[1], user("skill", text));
  assert.ok(
    full.sources
      .filter((row) => row.kind === "file")
      .every((row) => row.text.endsWith("…")),
  );
  const minimal = full.sources.map((row) =>
    row.id === "skill" ? row : { ...row, text: row.id + "…" },
  );
  const budget = JSON.stringify(minimal).length;
  assert.deepEqual(build(sources, { maxChars: budget }).sources, minimal);
  assert.throws(() => build(sources, { maxChars: budget - 1 }), RangeError);
  assert.deepEqual(
    build([skill], { maxChars: 0, excludeIds: ["skill"] }).sources,
    [],
  );
  const optional = [{ ...skill, required: false }];
  const size = JSON.stringify([user("skill", text)]).length;
  assert.equal(build(optional, { maxChars: size - 1 }).omitted, 1);
  assert.equal(build(optional, { maxChars: size }).text.length, size);
});

test("corrections survive long unpunctuated Unicode and decimal punctuation", () => {
  const source = user("a", "👩🏽‍🚀".repeat(100000) + " must retain fees in GBP");
  const excerpt = build([source], { maxChars: 128 });
  assert.match(excerpt.sources[0].text, /must retain fees in GBP$/);
  assert.ok(excerpt.text.length <= 128);
  const sources = [user("b", "I prefer USD. Only EUR at 1.25. Thanks.")];
  assert.deepEqual(extractContextHighlights({ sources }), [
    { ...user("b", "Only EUR at 1.25."), category: "decision" },
  ]);
});

test("ranking preserves fractional priorities, signed zero ties and safe integer budgets", () => {
  const sources = [
    user("a", "USD", { priority: 0 }),
    user("b", "EUR", { priority: -0 }),
  ];
  assert.equal(build(sources, { maxChars: 52 }).sources[0].id, "b");
  sources[0].priority = Number.MIN_VALUE;
  assert.equal(build(sources, { maxChars: 52, query: "EUR" }).sources[0].id, "a");
  for (const maxChars of [2 ** 32, Number.MAX_SAFE_INTEGER]) {
    assert.deepEqual(build(sources, { maxChars }), build(sources));
  }
});

test("folded query matches keep the original Unicode passage and host scope", (t) => {
  const hidden = user("hidden", "EXCLUDED");
  const visible = user("a", "👩🏽‍🚀".repeat(80) + " ﬁle𠮷野家 " + "b".repeat(90));
  const normalize = String.prototype.normalize;
  t.mock.method(String.prototype, "normalize", function (...args) {
    assert.notEqual(String(this), hidden.text);
    return normalize.apply(this, args);
  });
  const result = build([hidden, visible], {
    query: "ＦＩＬＥ",
    excludeIds: [hidden.id],
    maxChars: 90,
  });
  assert.equal(result.sources.length, 1);
  assert.match(result.sources[0].text, / ﬁle𠮷野家 /u);
  assert.ok(result.text.length <= 90);
  assert.deepEqual(extractContextHighlights({
    sources: [hidden, user("b", "我喜欢双栏。")], authorizedIds: ["b"],
  }).map((item) => item.id), ["b"]);
});

test("folding limits apply to unique changed words after source selection", () => {
  const dense = user("a", Array.from({ length: 65_537 }, (_, i) => "W" + i).join(" "));
  const keep = user("b", "OK ".repeat(65_537) + "WANTED");
  const options = { query: "wanted", maxChars: 96 };
  assert.throws(() => build([dense], options), {
    name: "RangeError",
    message: /65536 unique folded words/,
  });
  const result = build([dense, keep], { ...options, excludeIds: ["a"] });
  assert.match(result.sources[0].text, /WANTED$/);
});

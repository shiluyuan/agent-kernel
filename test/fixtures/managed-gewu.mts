// Deterministic bridge-v1 peer. It has no DB access or model endpoint.
// The Rust Worker must dispatch every callback and enforce the tool subset.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const trace = process.argv[2];
const source = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const event = (type, data) => send({ op: "event", type, data });
const receive = async () => JSON.parse((await source.next()).value);
let role;
let counter = 0;
function record(action, detail = {}) {
  appendFileSync(trace, JSON.stringify({ pid: process.pid, role, action, ...detail }) + "\n");
}
async function ask(tool, input, { denied = false } = {}) {
  const callId = "call-" + ++counter;
  const requestId = "request-" + counter;
  record("ask", { tool, callId });
  event("tool.started", { name: tool, callId });
  send({ op: "ask", kind: "tool", data: { requestId, callId, tool, input } });
  const reply = await receive();
  assert.equal(reply.op, "reply");
  assert.equal(reply.id, requestId);
  const status = reply.error ?? reply.data.status;
  record("reply", { tool, status });
  event("tool.completed", { name: tool, callId, status });
  assert.equal(status, denied ? "denied" : "succeeded");
  return reply.data?.output;
}

function finish(text) {
  event("message.completed", { messageId: "answer", role: "assistant", text });
  send({ op: "end", outcome: "succeeded" });
}
// Scripted routing tests the Host, never a model's decision-making ability.
// The answer is computed only from child summaries and attested tool refs.
function compare({ analyst, reviewer }) {
  const { baseline, current, unit } = JSON.parse(analyst.text);
  const definition = JSON.parse(reviewer.text);
  const refs = [analyst.evidence[0], reviewer.evidence[0]].filter(Boolean);
  const cite = (text) => [text, ...refs.map((ref) => "[" + ref + "]")].join(" ");
  if (new Set(refs).size !== 2) return cite("缺少独立证据，暂不比较。");
  if (unit !== "CNY" || unit !== definition.unit) return cite("金额口径不一致，暂不比较。");
  if (![baseline, current].every((n) => Number.isSafeInteger(n) && n >= 0)) {
    return cite("指标数值无效，暂不比较。");
  }
  const amount = (value) => value.toLocaleString("en-US") + " 元";
  const change = current - baseline;
  const direction = change < 0 ? "减少" : "增加";
  const absolute = change === 0 ? "金额持平" : direction + " " + amount(Math.abs(change));
  let rate = "基期为零，相对变化无定义";
  if (baseline !== 0) {
    const percent = (Math.abs(change) / baseline * 100).toLocaleString("en-US");
    rate = change === 0 ? "变化率为 0%" : (change < 0 ? "下降 " : "上升 ") + percent + "%";
  }
  return cite("基期 " + amount(baseline) + "，本期 " + amount(current) + "，" +
    absolute + "，" + rate + "。现有证据无法确定原因。");
}

async function run() {
  const prepare = await receive();
  assert.equal(prepare.op, "prepare");
  assert.ok(["fixture", "review-engine"].includes(prepare.agentRef));
  assert.deepEqual(prepare.mcpServers, {});
  assert.deepEqual(prepare.tools, []);
  const names = prepare.callbackTools.map((tool) => tool.name).sort();
  if (names.includes("delegate")) {
    role = "primary";
    assert.deepEqual(names, ["delegate", "lookup_definition", "query_metrics", "wait"]);
    assert.match(prepare.systemPrompt, /格物/);
  } else if (names.includes("query_metrics")) {
    role = "analyst";
    assert.deepEqual(names, ["query_metrics"]);
    assert.match(prepare.systemPrompt, /只调用 query_metrics/);
  } else {
    role = "reviewer";
    assert.deepEqual(names, ["lookup_definition"]);
    assert.match(prepare.systemPrompt, /只调用 lookup_definition/);
  }
  record("prepare", { names, agentRef: prepare.agentRef });
  send({ op: "ready", sessionId: randomUUID(), version: 1 });
  const frame = await receive();
  assert.equal(frame.op, "run");
  let input = frame.input;
  if (role !== "reviewer") {
    const { userInput, skillReferences } = JSON.parse(input);
    assert.equal(skillReferences.length, 1);
    assert.equal(skillReferences[0].source, "skills/attribution/SKILL.md");
    assert.match(skillReferences[0].text, /基期为零/);
    input = userInput;
  }
  record("accepted");
  send({ op: "accepted" });
  const args = { metric: "demo_visits", scope: "aggregate" };
  const cases = ["compare", "random", "zero", "missing", "mismatch", "invalid"];
  if (role !== "primary") {
    assert.ok(cases.includes(input));
    const target = { metric: "revenue", scope: "aggregate", scenario: input };
    if (role === "analyst") {
      // Neither the reviewer's tool nor nested delegation may reach a handler.
      await ask("lookup_definition", target, { denied: true });
      await ask("delegate", { role: "reviewer", input, tokens: 10 }, { denied: true });
      const { baseline, current, unit } = await ask("query_metrics", target);
      finish(JSON.stringify({ baseline, current, unit }));
    } else {
      const { unit } = await ask("lookup_definition", target);
      finish(JSON.stringify({ unit }));
    }
  } else if (input === "hello") {
    finish("你好！");
  } else if (input === "simple") {
    const result = await ask("query_metrics", args);
    finish("visits=" + result.count);
  } else if (cases.includes(input)) {
    const analyst = await ask("delegate", { role: "analyst", input, tokens: 1000 });
    const reviewer = await ask("delegate", { role: "reviewer", input, tokens: 1000 });
    assert.notEqual(analyst.childId, reviewer.childId);
    assert.notEqual(analyst.runId, reviewer.runId);
    await ask("delegate", { role: "analyst", input, tokens: 1000 }, { denied: true });
    const children = await ask("wait", { handles: [analyst, reviewer] });
    assert.equal(children.length, 2);
    const reports = {};
    for (const child of children) {
      assert.equal(child.status, "succeeded");
      assert.deepEqual(child.handle, child.role === "analyst" ? analyst : reviewer);
      reports[child.role] = child.summary;
    }
    finish(compare(reports));
  } else if (input === "restricted") {
    await ask("query_metrics", { ...args, scope: "private" }, { denied: true });
    await ask("delegate", { role: "admin", input: "forbidden", tokens: 50 }, { denied: true });
    finish("denied");
  } else if (input === "cancel") {
    event("message.delta", { messageId: "partial", role: "assistant", text: "awaiting cancellation" });
    await source.next();
    throw Error("expected cancellation");
  } else {
    throw Error("unexpected fixture prompt");
  }
}

try {
  await run();
} catch (error) {
  record("failed", { message: error.message });
  send({ op: "error", message: "fixture assertion failed" });
}

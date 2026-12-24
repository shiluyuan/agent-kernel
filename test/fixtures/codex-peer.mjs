import { createInterface } from "node:readline";
const send = (v) => process.stdout.write(JSON.stringify(v) + "\n"),
  reply = (id, result) => send({ id, result }),
  thread = "thread-A",
  turn = "turn-A";
let ready = false,
  roots = [],
  sandbox, developerInstructions;
const notice = (method, extra) =>
  send({ method, params: { threadId: thread, turnId: turn, ...extra } });
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (f.method === "initialize") reply(f.id, { userAgent: "fixture" });
  else if (f.method === "skills/extraRoots/set") {
    roots = f.params.extraRoots;
    reply(f.id, {});
  } else if (f.method === "thread/start" || f.method === "thread/resume") {
    if (f.method === "thread/resume") {
      if (f.params.threadId !== thread || f.params.excludeTurns !== true)
        throw Error("expected a metadata-only resume for this thread");
    } else if ("excludeTurns" in f.params) {
      throw Error("unexpected resume field on thread/start");
    }
    sandbox = f.params.sandbox;
    developerInstructions = f.params.developerInstructions;
    reply(f.id, { thread: { id: thread } });
  } else if (f.method === "turn/steer") {
    if (f.params.expectedTurnId !== turn || f.params.threadId !== thread)
      throw Error("wrong turn");
    const text = f.params.input[0].text;
    if (text === "lose connection") process.exit(0);
    if (text === "remain pending") continue;
    if (text === "reject") {
      send({ id: f.id, error: { code: -32000, message: "native rejection" } });
      continue;
    }
    reply(f.id, { turnId: text === "wrong reply" ? "other" : turn });
    if (text === "finish")
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
  } else if (f.method === "turn/start") {
    reply(f.id, { turn: { id: turn } });
    const text = f.params.input[0].text;
    if (text === "resume with activity") {
      const partial = { type: "agentMessage", id: "p", phase: "partial_answer" };
      notice("item/started", { item: partial });
      notice("item/agentMessage/delta", { itemId: partial.id, delta: "Draft" });
      // Some providers omit the phase on the completed item.
      notice("item/completed", { item: { type: "agentMessage", id: partial.id, text: "Draft" } });
      for (const [agentThreadId, kind] of [
        ["A", "started"], ["B", "started"], ["A", "interacted"],
        ["B", "interrupted"], ["A", "completed"], ["C", "futureKind"],
      ]) {
        const item = { type: "subAgentActivity", id: agentThreadId + kind, agentThreadId, kind };
        notice("item/started", { item });
        notice("item/completed", { item });
      }
      notice("item/completed", {
        item: { type: "agentMessage", id: "f", phase: "final_answer", text: "Final" },
      });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text.startsWith("Template proof:")) {
      notice("item/completed", { item: { type: "agentMessage", id: "proof", text: JSON.stringify({text, developerInstructions}) } });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text === "search and summary") {
      notice("item/reasoning/summaryTextDelta", { itemId: "reason", delta: "Checking" });
      notice("item/completed", { item: { id: "reason", type: "reasoning", summary: ["Checked"] } });
      notice("item/completed", { item: { id: "web", type: "webSearch", results: [{title: "Private snippet"}] } });
      notice("item/started", { item: { id: "retry", type: "webSearch", query: "example" } });
      notice("item/completed", { item: { id: "retry", type: "webSearch", status: "failed", results: [] } });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text === "plan") {
      notice("turn/plan/updated", {
        plan: [
          { step: "Inspect files", status: "inProgress" },
          { step: "Run tests", status: "pending" },
        ],
      });
      notice("turn/plan/updated", {
        plan: [
          { step: "Inspect files", status: "completed" },
          { step: "Run tests", status: "completed" },
        ],
      });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text === "workspace") {
      notice("item/started", {
        item: {
          type: "commandExecution",
          id: "shell",
          command: "example",
          status: "inProgress",
        },
      });
      notice("item/commandExecution/outputDelta", {
        itemId: "shell",
        delta: "part",
      });
      notice("item/completed", {
        item: {
          type: "commandExecution",
          id: "shell",
          command: "example",
          status: "completed",
          aggregatedOutput: "whole",
        },
      });
      notice("item/completed", {
        item: {
          type: "fileChange",
          id: "edit",
          status: "completed",
          changes: [{ path: "note", diff: "-old\n+new" }],
        },
      });
      notice("turn/diff/updated", { diff: "@@ unified @@" });
      notice("item/completed", {
        item: {
          type: "agentMessage",
          id: "answer",
          text: JSON.stringify([
            f.params.input[1]?.text,
            f.params.input[2]?.url?.split(",")[0],
          ]),
        },
      });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text === "hold") continue;
    if (text === "skills") {
      notice("item/started", {
        item: { type: "agentMessage", id: "m", phase: "commentary" },
      });
      notice("item/agentMessage/delta", { itemId: "m", delta: "Plan" });
      notice("item/completed", {
        item: {
          type: "agentMessage",
          id: "m",
          text: "Plan",
          phase: "commentary",
        },
      });
      notice("item/started", {
        item: {
          type: "collabAgentToolCall",
          id: "c",
          agentsStates: { child: { status: "running" } },
        },
      });
      notice("item/completed", {
        item: {
          type: "collabAgentToolCall",
          id: "c",
          agentsStates: { child: { status: "completed" } },
        },
      });
      notice("item/completed", {
        item: {
          type: "agentMessage",
          id: "final",
          text: JSON.stringify({
            sandbox,
            roots,
            skills: f.params.input.slice(1),
          }),
          phase: "final_answer",
        },
      });
      notice("turn/completed", { turn: { id: turn, status: "completed" } });
      continue;
    }
    if (text === "callback") {
      send({
        id: 10,
        method: "item/tool/call",
        params: {
          threadId: thread,
          turnId: turn,
          callId: "c1",
          tool: "lookup",
          arguments: { word: "foo" },
        },
      });
    } else
      send({
        id: 11,
        method: "item/tool/requestUserInput",
        params: {
          threadId: thread,
          turnId: turn,
          questions: [
            {
              id: "topic",
              question: "Pick a subject",
              options: [{ label: "Docs" }, { label: "Tests" }],
            },
          ],
        },
      });
  } else if (f.id === 10 || f.id === 11) {
    if (ready) throw Error("Duplicate callback");
    ready = true;
    const text =
      f.id === 10
        ? String(f.result.success)
        : f.result.answers.topic.answers[0];
    notice("item/reasoning/textDelta", { itemId: "reason", delta: "private" });
    notice("item/reasoning/summaryTextDelta", {
      itemId: "reason",
      summaryIndex: 0,
      delta: "Checking the result",
    });
    notice("item/completed", {
      item: {
        type: "reasoning",
        id: "reason",
        summary: ["Checked the result"],
        content: ["private"],
      },
    });
    notice("thread/tokenUsage/updated", {
      tokenUsage: {
        total: { inputTokens: 40, outputTokens: 5, cachedInputTokens: 2 },
      },
    });
    notice("item/agentMessage/delta", { itemId: "m", delta: text });
    notice("item/completed", { item: { type: "agentMessage", id: "m", text } });
    notice("turn/completed", { turn: { id: turn, status: "completed" } });
  }
}

import { createInterface } from "node:readline";
const send = (v) => process.stdout.write(JSON.stringify(v) + "\n"),
  reply = (id, result) => send({ id, result }),
  thread = "thread-A",
  turn = "turn-A";
let ready = false;
const notice = (method, extra) =>
  send({ method, params: { threadId: thread, turnId: turn, ...extra } });
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (f.method === "initialize") reply(f.id, { userAgent: "fixture" });
  else if (f.method === "thread/start" || f.method === "thread/resume")
    reply(f.id, { thread: { id: thread } });
  else if (f.method === "turn/start") {
    reply(f.id, { turn: { id: turn } });
    const text = f.params.input[0].text;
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

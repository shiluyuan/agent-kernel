import { createInterface } from "node:readline";
const send = (value) => process.stdout.write(JSON.stringify(value) + "\n");
const finish = (text) => {
  const ids = { threadId: "thread", turnId: "turn" };
  send({
    method: "item/completed",
    params: { ...ids, item: { id: "message", type: "agentMessage", text } },
  });
  send({
    method: "turn/completed",
    params: { ...ids, turn: { id: "turn", status: "completed" } },
  });
};
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line);
  if (f.method === "initialize")
    send({ id: f.id, result: { userAgent: "probe-fixture" } });
  if (f.method === "thread/start")
    send({ id: f.id, result: { thread: { id: "thread" } } });
  if (f.method === "turn/start") {
    send({ id: f.id, result: { turn: { id: "turn" } } });
    const text = f.params.input[0].text;
    if (text.includes("Call lookup"))
      send({
        id: 99,
        method: "item/tool/call",
        params: {
          threadId: "thread",
          turnId: "turn",
          callId: "c",
          tool: "lookup",
          arguments: { word: "peach" },
        },
      });
    else finish(text.includes("Use the native") ? "DONE" : text);
  }
  if (f.id === 99 && f.result)
    finish(JSON.parse(f.result.contentItems[0].text).output);
}

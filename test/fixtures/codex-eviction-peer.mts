import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\n");
const reply = (id, result) => send({ id, result });
let next = 0;
function complete(threadId) {
  send({
    method: "item/completed",
    params: {
      threadId,
      turnId: "t",
      item: { type: "agentMessage", id: "a", text: threadId },
    },
  });
  send({
    method: "turn/completed",
    params: { threadId, turn: { id: "t", status: "completed" } },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") reply(id, { userAgent: "local-fixture" });
  if (method === "thread/start")
    reply(id, { thread: { id: "thread-" + next++ } });
  if (method === "turn/start") {
    reply(id, { turn: { id: "t" } });
    if (params.input[0].text === "hold") {
      const timer = setInterval(() => {
        if (existsSync("finish")) {
          clearInterval(timer);
          complete(params.threadId);
        }
      }, 10);
      timer.unref();
    } else complete(params.threadId);
  }
  if (method === "thread/unsubscribe") {
    if (process.argv[2] === "error")
      send({ id, error: { code: -32010, message: "failure" } });
  }
}

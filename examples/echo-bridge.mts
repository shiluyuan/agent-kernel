// A local bridge-v1 example for checking transport, persistence and packaging without a model account.
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const write = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.op === "prepare" && frame.version === 1) {
    write({ op: "ready", version: 1, sessionId: randomUUID() });
  } else if (frame.op === "run") {
    write({ op: "accepted" });
    write({
      op: "event",
      type: "message.completed",
      data: { messageId: "answer", role: "assistant", text: frame.input },
    });
    write({ op: "end", outcome: "succeeded" });
  }
}

import { createInterface } from "node:readline";
const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.op === "prepare") {
    if (frame.agentRef !== "desk" || frame.capabilities.includes("image-input"))
      throw Error("Invalid grant");
    send({ op: "ready", version: 1, sessionId: "custom-session" });
  } else if (frame.op === "run") {
    send({ op: "accepted" });
    send({
      op: "event",
      type: "terminal.output",
      data: {
        terminalId: "command",
        mode: "snapshot",
        text: "done",
        truncated: false,
      },
    });
    send({
      op: "ask",
      kind: "tool",
      data: {
        requestId: "request",
        callId: "call",
        tool: "lookup",
        input: { word: "custom" },
      },
    });
  } else if (frame.op === "reply") {
    send({
      op: "event",
      type: "message.completed",
      data: { messageId: "m", role: "assistant", text: frame.data.output },
    });
    send({ op: "end", outcome: "succeeded" });
  }
}

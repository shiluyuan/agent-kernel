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
    if (
      ["burst-count", "burst-bytes", "burst-approval"].includes(frame.input)
    ) {
      const approve = frame.input === "burst-approval";
      if (approve) {
        send({
          op: "ask",
          kind: "approval",
          data: {
            requestId: "confirm",
            callId: "one",
            title: "Continue?",
            options: [
              { id: "yes", label: "Allow", effect: "allow", scope: "once" },
            ],
          },
        });
      }
      const byBytes = frame.input === "burst-bytes";
      for (let i = 0; i < (byBytes ? 160 : 2160); i++) {
        send({
          op: "event",
          type: "message.delta",
          data: {
            messageId: "burst",
            role: "assistant",
            text: byBytes ? "x".repeat(65536) : String(i),
          },
        });
      }
      if (!approve) send({ op: "end", outcome: "succeeded" });
      continue;
    }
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
  } else if (frame.op === "reply" && frame.id === "confirm") {
    send({
      op: "end",
      outcome: frame.data?.optionId === "yes" ? "succeeded" : "failed",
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

import { createInterface } from "node:readline";

const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.op === "prepare") {
    send({ op: "ready", version: 1, sessionId: "native" });
  } else if (frame.op === "run") {
    const { code, outcome, secret } = JSON.parse(frame.input);
    send({ op: "accepted" });
    send({
      op: "event",
      type: "message.completed",
      data: { messageId: "body", role: "assistant", text: "A partial answer." },
    });
    send({
      op: "event",
      type: "diagnostic",
      data: {
        code,
        severity: "warning",
        message: secret ? "PRIVATE_PROVIDER_DETAIL" : "length",
      },
    });
    send({
      op: "event",
      type: "diagnostic",
      data: { code: "generic", severity: "info", message: "handoff" },
    });
    send({ op: "end", outcome });
  }
}

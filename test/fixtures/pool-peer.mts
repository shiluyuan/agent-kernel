// Deliberately reuses native message IDs on every channel.
import { createInterface } from "node:readline";
import { randomUUID } from "node:crypto";
const pooling = process.env.AGENT_KERNEL_RUNTIME_POOL === "1";
for await (const line of createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line),
    { channel } = packet,
    frame = pooling ? packet.frame : packet;
  const write = (f) =>
    process.stdout.write(
      JSON.stringify(pooling ? { channel, frame: f } : f) + "\n",
    );
  if (frame.op === "prepare")
    write({
      op: "ready",
      version: 1,
      sessionId: frame.nativeSessionId ?? randomUUID(),
    });
  if (frame.op === "release") write({ op: "released", clean: true });
  if (frame.op === "run") {
    write({ op: "accepted" });
    if (frame.input === "exit") process.exit(31);
    if (frame.input === "hold") continue;
    const event = (type, text) =>
      write({
        op: "event",
        type,
        data: { role: "assistant", messageId: "same-id", text },
      });
    if (frame.input === "burst")
      for (let i = 0; i < 512; i++) event("message.delta", String(i));
    event("message.completed", frame.input);
    write({ op: "end", outcome: "succeeded" });
  }
}

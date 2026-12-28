// Preload this module in the real Node bridge to replace only the vendor SDK.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@deepseek-ai/dsh-sdk-client")
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});

export class DeepSeekHarness {
  constructor({ cwd }) {
    this.cwd = cwd;
  }
  async start() {}
  async close() {}
  session() {
    const sessionId = "local";
    return {
      id: sessionId,
      getWorkingDirectory: () => this.cwd,
      async run(input, { onNotification }) {
        const send = (method, data) =>
          onNotification({
            method,
            params: { sessionId, raw: "PRIVATE", ...data },
          });
        const event = (type, data) =>
          send("session.event", {
            event: { type, data: { extra: "PRIVATE", ...data } },
          });
        if (input.startsWith("native-")) {
          const finishReason = input.slice("native-".length);
          event("turn/start", { turn: 1 });
          for (const step of [1, 2]) {
            event("step/start", { turn: 1, step });
            // The installed SDK writes bare step/end in a finally block.
            event("step/end", { turn: 1, step });
            event("step/end", { turn: 1, step });
          }
          event("turn/end", {
            turn: 1,
            reason: { kind: finishReason, error: "PRIVATE" },
          });
          return { sessionId, events: [], finishReason };
        }
        send("session.status", { sessionId: "other", status: "idle" });
        send("subagent.started", {
          parentSessionId: "other",
          childId: "PRIVATE",
        });
        send("session.event", {
          sessionId: "other",
          event: { type: "step/start", data: { step: "PRIVATE" } },
        });
        event("assistant/attempt", { title: "PRIVATE" });
        event("turn/end", { turn: 0 });
        for (let i = 0; i < 2; i++) {
          send("session.status", { status: "running" });
          event("turn/start", { turn: 7 });
          event("step/start", {
            turnId: 7,
            stepId: 1,
            title: "inspect workspace",
          });
          event("step/end", { turn: 7, step: 1, reason: "timeout" });
          event("turn/end", {
            turn: 7,
            reason: { kind: "blocked", details: "PRIVATE" },
          });
          send("subagent.started", { childSessionId: "child" });
          send("subagent.finished", {
            childSessionId: "child",
            status: "ok",
            result: "PRIVATE",
          });
        }
        send("session.status", { state: "idle" });
        event("step/start", {
          turn: 8,
          step: 1,
          title: "x".repeat(9000),
          name: "second",
        });
        event("step/end", { turn: 8, step: 1 });
        return { sessionId, events: [], finishReason: input };
      },
    };
  }
}

// Also act as a legacy SDK peer or deliberately malformed sender.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  for await (const line of createInterface({ input: process.stdin })) {
    const packet = JSON.parse(line);
    if (packet.op === "prepare")
      send({ op: "ready", version: 1, sessionId: "local" });
    if (packet.op !== "run") continue;
    send({ op: "accepted" });
    if (packet.input === "legacy") {
      send({
        op: "event",
        type: "session.state_observed",
        data: { nativeSessionId: "local", state: "running" },
      });
    } else {
      send({
        op: "dsh.notice",
        type: "session.status",
        sessionId: packet.input === "foreign" ? "other" : "local",
        data: { status: packet.input === "large" ? "x".repeat(65) : "idle" },
      });
    }
    send({ op: "end", outcome: "succeeded" });
  }
}

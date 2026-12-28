// Run the actual bridge and replace only the SDK import.
import { registerHooks } from "node:module";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@anthropic-ai/claude-agent-sdk")
      return { url: import.meta.url, shortCircuit: true };
    return next(specifier, context);
  },
});

export function getSessionInfo() { throw Error("Unexpected resume"); }

export function query({ prompt, options }) {
  async function* stream() {
    const { value } = await prompt.next();
    const mode = value.message.content;
    const base = { session_id: options.sessionId, private_payload: "PRIVATE" };
    const system = (subtype, extra) => ({
      ...base, type: "system", subtype, task_id: "child", ...extra,
      prompt: "PRIVATE", summary: "PRIVATE", output_file: "PRIVATE",
    });
    yield {
      ...base, type: "assistant", parent_tool_use_id: "child",
      message: { id: "child", content: [{ type: "text", text: "PRIVATE" }] },
    };
    yield {
      ...base, type: "assistant",
      message: { id: "parent", content: [{ type: "text", text: "Visible" }] },
    };
    if (mode === "retry" || mode === "unknown-code") {
      yield {
        ...base, type: "assistant", error: mode === "retry" ? "rate_limit" : "not_a_public_code",
        message: { model: "<synthetic>", content: [{ type: "text", text: "PRIVATE" }] },
      };
    }
    for (let i = 0; i < 2; i++) {
      yield system("task_started", { subagent_type: "research", is_backgrounded: true });
      yield system("task_progress", { tool_use_id: "activity", description: "checking" });
      yield system("task_progress", { tool_use_id: "activity", description: "checking" });
      yield system("task_notification", { status: "stopped" });
      yield {
        ...base, type: "assistant", message: {
          id: "block", content: [{ type: "tool_use", id: "call", name: "lookup", input: {} }],
        },
      };
      yield {
        ...base, type: "tool_progress", tool_use_id: "call",
        tool_name: "lookup", elapsed_time_seconds: 2.8,
      };
      yield {
        ...base, type: "user",
        message: { content: [{
          type: "tool_result", tool_use_id: "call", content: [
            { type: "text", text: "ok", _meta: "PRIVATE" },
            { type: "thinking", thinking: "PRIVATE" },
          ],
        }] },
      };
    }
    yield system("task_started", { task_id: "x".repeat(513) });
    yield {
      ...base, type: "result", subtype: mode.startsWith("error_") ? mode : "success",
      stop_reason: mode, is_error: mode === "failed", errors: ["PRIVATE"],
      usage: {
        input_tokens: 21, output_tokens: 0, cache_read_input_tokens: 9,
        cache_creation_input_tokens: mode === "unsafe" ? 2 ** 53 : 4,
        internal: "PRIVATE",
      },
    };
  }
  const packets = stream();
  return {
    initializationResult: async () => ({}),
    next: () => packets.next(),
    close() {},
  };
}

// Deliberately old or malformed peer for compatibility checks.
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const send = (frame) => process.stdout.write(JSON.stringify(frame) + "\n");
  for await (const line of createInterface({ input: process.stdin })) {
    const packet = JSON.parse(line);
    if (packet.op === "prepare")
      send({ op: "ready", version: 1, sessionId: "local" });
    if (packet.op !== "run") continue;
    const mode = packet.input;
    send({ op: "accepted" });
    if (mode === "legacy") {
      send({
        op: "event", type: "delegation.observed",
        data: { nativeChildId: "child", phase: "started" },
      });
    } else if (mode === "bad-result") {
      send({ op: "end", outcome: {
        claudeSubtype: "success", isError: false, usage: { input_tokens: 2 ** 53 },
      } });
      continue;
    } else {
      send({
        op: "claude.notice", type: "task_started",
        sessionId: mode === "foreign" ? "other" : "local",
        data: {
          taskId: mode === "large" ? "x".repeat(513) : "child",
          ...(mode === "private" ? { raw: "PRIVATE" } : {}),
        },
      });
    }
    send({ op: "end", outcome: "succeeded" });
  }
}

// Deterministic stdio peer for permission, resume, lifecycle and failure regressions.
import { createInterface } from "node:readline";
const send = (v) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n");
const response = (id, result) => send({ id, result });
const sid = "acp-fixture-session";
let promptId;
const decisions = new Map();
const update = (data, sessionId = sid) =>
  send({ method: "session/update", params: { sessionId, update: data } });
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line),
    p = f.params;
  if (!f.method) {
    decisions.set(f.id, f.result?.outcome?.optionId ?? "cancelled");
    if (decisions.size === 2) {
      const text = [...decisions]
        .sort()
        .map(([k, v]) => k + "=" + v)
        .join(",");
      update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text },
      });
      update({
        sessionUpdate: "tool_call_update",
        toolCallId: "a",
        status: "completed",
        rawOutput: "done",
      });
      response(promptId, { stopReason: "end_turn" });
    }
    continue;
  }
  switch (f.method) {
    case "initialize":
      response(f.id, {
        protocolVersion: 1,
        agentCapabilities: { loadSession: process.argv[2] !== "no-resume" },
        authMethods: [],
      });
      break;
    case "session/new":
      response(f.id, { sessionId: sid });
      break;
    case "session/load":
      update(
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "historical" },
        },
        p.sessionId,
      );
      response(f.id, {});
      break;
    case "session/prompt": {
      promptId = f.id;
      const text = p.prompt[0].text;
      if (text === "wait") break;
      if (text === "crash") process.exit(17);
      update(
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "unrelated" },
        },
        "foreign",
      );
      update({
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "private" },
      });
      if (text !== "permissions") {
        update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "echo " + text },
        });
        response(f.id, { stopReason: "end_turn" });
        break;
      }
      for (const id of ["a", "b"]) {
        update({
          sessionUpdate: "tool_call",
          toolCallId: id,
          title: id,
          kind: "read",
          status: "pending",
          rawInput: { name: id },
        });
        send({
          id,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: id, title: id },
            options: [
              { optionId: "always", name: "Always", kind: "allow_always" },
              { optionId: "yes", name: "Allow", kind: "allow_once" },
              { optionId: "no", name: "Deny", kind: "reject_once" },
            ],
          },
        });
      }
      break;
    }
    default:
      if (f.id !== undefined)
        send({ id: f.id, error: { code: -32601, message: "unknown method" } });
  }
}

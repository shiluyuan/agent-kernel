// Deterministic stdio peer for permission, resume, lifecycle and failure regressions.
import { writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (v) =>
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...v }) + "\n");
const response = (id, result) => send({ id, result });
const sid = "acp-fixture-session";
let promptId,
  selected = "normal";
const modes = [
  { id: "normal", name: "Normal" },
  { id: "review", name: "Review" },
];
function configOptions() {
  return [
    {
      id: "behavior",
      category: "mode",
      name: "Mode",
      type: "select",
      currentValue: selected,
      options: modes.map(({ id, name }) => ({ value: id, name })),
    },
  ];
}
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
        agentCapabilities: {
          loadSession: process.argv[2] !== "no-resume",
          promptCapabilities: { image: process.argv[2] !== "no-image" },
        },
        authMethods: [],
      });
      break;
    case "session/new":
      response(f.id, {
        sessionId: sid,
        ...(process.argv[2] === "catalog"
          ? { modes: { currentModeId: selected, availableModes: modes } }
          : process.argv[2] === "modern"
            ? { configOptions: configOptions() }
            : {}),
      });
      break;
    case "session/set_mode":
      selected = p.modeId;
      response(f.id, {});
      break;
    case "session/set_config_option":
      selected = p.value;
      response(f.id, { configOptions: configOptions() });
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
      if (process.argv[2] === "trace-prompt")
        writeFileSync("received-prompt", "yes");
      promptId = f.id;
      const text = p.prompt[0].text;
      if (text === "workspace") {
        update({
          sessionUpdate: "available_commands_update",
          availableCommands: [
            { name: "review", description: "Review changes" },
          ],
        });
        update({
          sessionUpdate: "tool_call",
          toolCallId: "edit",
          title: "Edit note",
          kind: "edit",
          status: "in_progress",
          content: [
            {
              type: "diff",
              path: "/work/note",
              oldText: "original",
              newText: "revised",
            },
          ],
        });
        update({
          sessionUpdate: "tool_call_update",
          toolCallId: "edit",
          status: "completed",
        });
        update({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: JSON.stringify([
              selected,
              p.prompt[1]?.text,
              p.prompt[2]?.mimeType,
            ]),
          },
        });
        response(f.id, { stopReason: "end_turn" });
        break;
      }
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

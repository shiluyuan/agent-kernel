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
const scenario = process.argv[2];
function announce(name, id = sid) {
  update({
    sessionUpdate: "available_commands_update",
    availableCommands: [{ name, description: "Fixture command" }],
  }, id);
}
function early() {
  announce("older");
  update({ sessionUpdate: "config_option_update", configOptions: configOptions() });
  update({ sessionUpdate: "current_mode_update", currentModeId: "normal" });
  announce("foreign-command", "foreign");
  update({ sessionUpdate: "tool_call", toolCallId: "old", title: "historical", status: "in_progress" });
  send({
    id: "old",
    method: "session/request_permission",
    params: {
      sessionId: sid,
      toolCall: { toolCallId: "old", title: "historical" },
      options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
    },
  });
}
for await (const line of createInterface({ input: process.stdin })) {
  const f = JSON.parse(line),
    p = f.params;
  if (!f.method) {
    if (scenario === "approval-first" && f.id === "ask") {
      update({
        sessionUpdate: "tool_call_update", toolCallId: "a",
        status: "in_progress", rawInput: { path: "late-private" },
      });
      update({
        sessionUpdate: "tool_call_update", toolCallId: "a",
        status: "completed", rawOutput: f.result.outcome.optionId,
      });
      response(promptId, { stopReason: "end_turn" });
      continue;
    }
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
      if (scenario === "early") early();
      if (scenario === "large-catalog") {
        modes.unshift(...Array.from({ length: 256 }, (_, i) => ({
          id: "m" + i, name: "Mode " + i,
        })));
        response(f.id, { sessionId: sid, configOptions: configOptions() });
        break;
      }
      if (scenario === "foreign-options") announce("foreign-command", "foreign");
      if (scenario === "overflow")
        for (let i = 0; i < 129; i++) announce("overflow");
      if (["denied-mode", "misreported-mode", "empty-options"].includes(scenario)) {
        const options = configOptions();
        if (scenario === "denied-mode") options[0].options.pop();
        if (scenario === "empty-options") options[0].options = [];
        response(f.id, { sessionId: sid, configOptions: options });
        break;
      }
      response(f.id, {
        sessionId: sid,
        ...(process.argv[2] === "catalog"
          ? { modes: { currentModeId: selected, availableModes: modes } }
          : ["modern", "frames"].includes(scenario)
            ? { configOptions: configOptions() }
            : {}),
      });
      break;
    case "session/set_mode":
      selected = p.modeId;
      response(f.id, {});
      break;
    case "session/set_config_option":
      if (scenario !== "misreported-mode") selected = p.value;
      response(f.id, { configOptions: configOptions() });
      if (scenario === "early") {
        announce("latest");
        announce("foreign-command", "foreign");
      }
      break;
    case "session/load":
      if (scenario === "early") early();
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
      if (["trace-prompt", "empty-options", "foreign-options", "denied-mode",
        "misreported-mode", "overflow"].includes(scenario))
        writeFileSync("received-prompt", "yes");
      if (scenario === "metadata-error") {
        announce("latest");
        send({ id: f.id, error: { code: -32602, message: "Invalid input" } });
        break;
      }
      if (scenario === "approval-first") {
        promptId = f.id;
        update({ sessionUpdate: "tool_call", toolCallId: "a", title: "Read note", status: "pending" });
        send({
          id: "ask", method: "session/request_permission",
          params: {
            sessionId: sid, toolCall: { toolCallId: "a", title: "Read note" },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
        });
        break;
      }
      if (scenario === "usage-error") {
        update({ sessionUpdate: "usage_update", size: 128000, used: 4000 });
        send({ id: f.id, error: { code: -32602, message: "Invalid input" } });
        break;
      }
      if (scenario === "frames") {
        const { frames, result } = JSON.parse(p.prompt[0].text);
        for (const frame of frames) update(frame);
        response(f.id, { stopReason: "end_turn", ...result });
        break;
      }
      if (scenario === "segments") {
        for (let i = 0; i < 12; i++) {
          update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: String(i) } });
          update({ sessionUpdate: "tool_call", toolCallId: "call-" + i, title: "read", status: "completed" });
        }
        response(f.id, { stopReason: "end_turn" });
        break;
      }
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

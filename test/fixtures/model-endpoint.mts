import { createServer } from "node:http";
import { sendTextResponse } from "./responses-stream.mjs";
const expected = "Transport checked.";
export async function endpoint(mode) {
  const requests = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, "http://localhost").pathname;
    const responses = path === "/v1/responses";
    if (!responses && !path.endsWith("/messages")) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify(
          path.includes("models")
            ? {
                data: [
                  {
                    id: "deepseek-v4-flash",
                    type: "model",
                    display_name: "DeepSeek",
                  },
                ],
              }
            : { input_tokens: 5 },
        ),
      );
      return;
    }
    let bytes = "";
    for await (const chunk of req) bytes += chunk;
    const input = JSON.parse(bytes);
    requests.push({
      model: input.model,
      hasImage: [input.messages, input.input].some(
        (rows) =>
          Array.isArray(rows) &&
          rows.some(
            (row) =>
              Array.isArray(row.content) &&
              row.content.some(
                (part) =>
                  part.type === "input_image" ||
                  (part.type === "image" &&
                    part.source?.media_type === "image/png"),
              ),
          ),
      ),
      path,
      usesRouteCredential:
        req.headers.authorization === "Bearer loopback-responses",
      tools: (input.tools ?? []).map((t) => t.name),
      formatSeen: JSON.stringify(input.messages ?? []).includes("Output format = brief-table"),
      skillSeen: JSON.stringify(input.messages ?? []).includes(
        "portable-skill-proof",
      ),
      hostInstruction: JSON.stringify(
        input.system ?? input.instructions ?? "",
      ).includes("integration-persona"),
      receivedOutput: JSON.stringify(input.messages ?? []).includes(
        "host-result-41",
      ),
    });
    if (responses)
      return sendTextResponse(res, input.model, expected, requests.length);
    if (mode === "claude-rejected" || mode === "dsh-rejected") {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: {
            type: "permission_error",
            message: "Provider detail for operators only",
          },
        }),
      );
      return;
    }
    const msg = {
      id: "msg_" + requests.length,
      type: "message",
      role: "assistant",
      model: input.model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 8, output_tokens: 0 },
    };
    const stopReason = mode === "dsh-limit" ? "max_tokens" : "end_turn";
    if (!input.stream) {
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          ...msg,
          content: [{ type: "text", text: expected }],
          stop_reason: stopReason,
        }),
      );
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
    });
    const frames = [
      { type: "message_start", message: msg },
      {
        type: "content_block_start",
        index: 0,
        content_block: { type: "text", text: "" },
      },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: expected },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: { output_tokens: 3 },
      },
      { type: "message_stop" },
    ];
    if (
      mode === "dsh-questions" &&
      Array.isArray(input.tools) &&
      input.tools.some((t) => t.name === "ask_user_question") &&
      !JSON.stringify(input.messages).includes("tool_result")
    ) {
      frames[1].content_block = {
        type: "tool_use",
        id: "call_question",
        name: "ask_user_question",
        input: {},
      };
      frames[2].delta = {
        type: "input_json_delta",
        partial_json: JSON.stringify({
          questions: [
            {
              id: "format",
              question: "Choose a format",
              options: [
                { label: "Short", description: "Short form" },
                { label: "Long", description: "Long form" },
              ],
            },
          ],
        }),
      };
      frames[4].delta.stop_reason = "tool_use";
    }
    const selectedTool = input.tools?.find((t) =>
      t.name.endsWith("lookup"),
    )?.name;
    if (
      (mode.startsWith("dsh-host") ||
        (mode === "extensions" && selectedTool)) &&
      !JSON.stringify(input.messages).includes("tool_result")
    ) {
      frames[1].content_block = {
        type: "tool_use",
        id: "native-call-41",
        name: selectedTool ?? "lookup",
        input: {},
      };
      frames[2].delta = {
        type: "input_json_delta",
        partial_json: JSON.stringify({ word: "hello" }),
      };
      frames[4].delta.stop_reason = "tool_use";
    }
    for (const data of frames)
      res.write(
        "event: " + data.type + "\ndata: " + JSON.stringify(data) + "\n\n",
      );
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: "http://127.0.0.1:" + server.address().port,
    requests,
    stop: () => new Promise((r) => server.close(r)),
  };
}

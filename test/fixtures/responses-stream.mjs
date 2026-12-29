import { randomUUID } from "node:crypto";

// A complete text item on the OpenAI Responses SSE wire.
export function sendTextResponse(res, model, text, index, deltas = [text]) {
  const id = "resp_" + index;
  const item = { type: "message", id: "msg_" + index, role: "assistant" };
  const part = { type: "output_text", text: "", annotations: [] };
  const message = {
    ...item,
    status: "completed",
    content: [{ ...part, text }],
  };
  const response = {
    id,
    model,
    object: "response",
    status: "in_progress",
    output: [],
  };
  const itemIndex = { output_index: 0, item_id: item.id };
  const contentIndex = { ...itemIndex, content_index: 0 };
  const frames = [
    { type: "response.created", response },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    { type: "response.content_part.added", ...contentIndex, part },
    ...deltas.map((delta) => ({
      type: "response.output_text.delta", ...contentIndex, delta,
    })),
    { type: "response.output_text.done", ...contentIndex, text },
    {
      type: "response.content_part.done",
      ...contentIndex,
      part: { ...part, text },
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [message],
        usage: { input_tokens: 8, output_tokens: 3, total_tokens: 11 },
      },
    },
  ];
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const [sequence_number, frame] of frames.entries()) {
    res.write(
      "event: " +
        frame.type +
        "\ndata: " +
        JSON.stringify({ ...frame, sequence_number }) +
        "\n\n",
    );
  }
  res.end();
}

// The same isolated SSE response for supported SDK engines.
export function replyToEngine({ res, body }, text) {
  const id = randomUUID();
  if (!body.messages) return sendTextResponse(res, body.model, text, id);
  const message = {
    id,
    role: "assistant",
    type: "message",
    model: body.model,
    content: [],
    stop_reason: null,
    stop_sequence: null,
    usage: { input_tokens: 8, output_tokens: 0 },
  };
  res.writeHead(200, { "content-type": "text/event-stream" });
  const event = (type, payload) =>
    res.write(
      "event: " +
        type +
        "\ndata: " +
        JSON.stringify({ type, ...payload }) +
        "\n\n",
    );
  event("message_start", { message });
  event("content_block_start", {
    index: 0,
    content_block: { type: "text", text: "" },
  });
  event("content_block_delta", {
    index: 0,
    delta: { type: "text_delta", text },
  });
  event("content_block_stop", { index: 0 });
  event("message_delta", {
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 3 },
  });
  event("message_stop", {});
  res.end();
}

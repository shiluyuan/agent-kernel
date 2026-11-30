// A complete text item on the OpenAI Responses SSE wire.
export function sendTextResponse(res, model, text, index) {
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
    { type: "response.output_text.delta", ...contentIndex, delta: text },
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

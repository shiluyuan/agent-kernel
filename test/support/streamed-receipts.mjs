// Paid, opt-in Responses acceptance. Relay only the synthetic conversation
// extracted from the engine request. Do not forward engine metadata or tools.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export function receiptRelay(model) {
  const key = process.env.KERNEL_RESPONSES_KEY;
  delete process.env.KERNEL_RESPONSES_KEY;
  assert.ok(
    key && model && process.env.KERNEL_RESPONSES_URL,
    "Set KERNEL_RESPONSES_URL, KERNEL_RESPONSES_KEY and KERNEL_MODEL",
  );
  const url = new URL(process.env.KERNEL_RESPONSES_URL);
  assert.ok(
    url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      url.pathname.endsWith("/responses"),
    "Use the authorized HTTPS Responses endpoint",
  );
  let remaining = 32;
  return async ({ prompts, previous, body, res }, cancel) => {
    assert.ok(remaining-- > 0, "Acceptance request limit reached");
    const input = [];
    if (previous.length)
      input.push(
        { role: "user", content: prompts[0] },
        { role: "assistant", content: previous[0] },
      );
    input.push({ role: "user", content: prompts.at(-1) });
    const response = await fetch(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(45000),
      headers: {
        Authorization: "Bearer " + key,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ model, stream: true, input, store: false }),
    });
    assert.ok(
      response.ok &&
        response.headers.get("content-type")?.includes("text/event-stream"),
      "Expected a Responses stream, HTTP " + response.status,
    );
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
    });
    const event = (type, data) =>
      res.write(
        "event: " +
          type +
          "\ndata: " +
          JSON.stringify({ type, ...data }) +
          "\n\n",
      );
    const decoder = new TextDecoder();
    let tail = "",
      text = "",
      observed = false,
      output = 0;
    for await (const piece of response.body) {
      const lines = (tail + decoder.decode(piece, { stream: true })).split(
        "\n",
      );
      tail = lines.pop();
      assert.ok(tail.length < 1024 * 1024);
      for (const line of lines) {
        if (!line.startsWith("data:")) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        const packet = JSON.parse(raw);
        if (packet.response?.model) {
          assert.ok(
            packet.response.model === model,
            "Unexpected provider model",
          );
          observed = true;
        }
        if (packet.type === "response.completed")
          output = packet.response?.usage?.output_tokens ?? 0;
        const delta =
          packet.type === "response.output_text.delta" ? packet.delta : "";
        // Capture the upstream usage receipt even when we withhold the rest
        // of the response from the engine to test caller cancellation.
        const hold = cancel && text.length > 0;
        text += delta;
        if (hold) continue;
        if (!body.messages) event(packet.type, packet);
        else if (packet.type === "response.created") {
          // Claude Code expects Messages. Only text is adapted for this test.
          event("message_start", {
            message: {
              id: "msg_" + randomUUID(),
              type: "message",
              role: "assistant",
              content: [],
              model,
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          });
          event("content_block_start", {
            index: 0,
            content_block: { type: "text", text: "" },
          });
        } else if (delta)
          event("content_block_delta", {
            index: 0,
            delta: { type: "text_delta", text: delta },
          });
        else if (packet.type === "response.completed") {
          event("content_block_stop", { index: 0 });
          event("message_delta", {
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: output },
          });
          event("message_stop", {});
        }
      }
    }
    if (!cancel) res.end();
    assert.ok(
      observed && Number.isSafeInteger(output) && output > 0,
      "Missing model or metered completion",
    );
    return text;
  };
}

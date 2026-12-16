// Explicitly invoked acceptance only. Never put the upstream key into a child or an engine's files.
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
export const model = "deepseek-v4.1-flash";

export async function goRelay(backend, key, receipts) {
  const token = randomUUID();
  const session = randomUUID();
  const messages = backend === "claude";
  const path = messages ? "/v1/messages" : "/v1/responses";
  const endpoint =
    "https://opencode.ai/inference/go/" +
    (messages ? "anthropic" : "openai") +
    path;
  const server = createServer(async (req, res) => {
    res.on("error", () => {});
    const reject = (status) => res.writeHead(status).end();
    if (
      req.method !== "POST" ||
      req.url.split("?")[0] !== path ||
      req.headers.authorization !== "Bearer " + token
    )
      return reject(403);
    if (receipts.length >= 6) return reject(429);
    const stop = new AbortController();
    res.once("close", () => stop.abort());
    const record = { status: 0, stream: false, models: [], metered: false };
    receipts.push(record);
    try {
      const parts = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 1024 * 1024) return reject(413);
        parts.push(chunk);
      }
      const body = Buffer.concat(parts);
      const data = JSON.parse(body);
      if (data.model !== model || data.stream !== true) return reject(400);
      const response = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer " + key,
          "x-opencode-session": session,
          ...(messages ? { "anthropic-version": "2023-06-01" } : {}),
        },
        redirect: "error",
        body,
        signal: AbortSignal.any([stop.signal, AbortSignal.timeout(85000)]),
      });
      record.status = response.status;
      record.stream =
        response.headers.get("content-type")?.includes("text/event-stream") ===
        true;
      if (!response.ok || !record.stream) {
        const reason = (await response.json().catch(() => null))?.error?.type;
        if (/^[A-Za-z0-9._-]{1,60}$/.test(reason ?? "")) record.error = reason;
        return reject(response.ok ? 502 : response.status);
      }
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
      });
      let tail = "";
      const decoder = new TextDecoder();
      async function* observe(source) {
        for await (const chunk of source) {
          const lines = (tail + decoder.decode(chunk, { stream: true })).split(
            "\n",
          );
          tail = lines.pop();
          if (tail.length > 1024 * 1024) throw Error("Oversized event");
          for (const line of lines) {
            if (!line.startsWith("data:")) continue;
            const value = line.slice(5).trim();
            if (!value || value === "[DONE]") continue;
            const e = JSON.parse(value);
            const payload = e.message ?? e.response ?? e;
            if (payload.model && !record.models.includes(payload.model))
              record.models.push(
                payload.model === model ? model : "unexpected",
              );
            const usage = payload.usage ?? e.usage;
            if (usage?.output_tokens > 0) record.metered = true;
          }
          yield chunk;
        }
      }
      await pipeline(Readable.fromWeb(response.body), observe, res);
    } catch {
      if (!res.headersSent) reject(502);
      else res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    token,
    origin: "http://127.0.0.1:" + server.address().port,
    async close() {
      const done = once(server, "close");
      server.close();
      server.closeAllConnections();
      await done;
    },
  };
}

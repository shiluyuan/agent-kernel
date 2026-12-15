import { createServer } from "node:http";
import { randomBytes } from "node:crypto";

// Join process-local live attempts with durable session events by their committed sequence.
export async function openHost(config, out) {
  const token = randomBytes(32).toString("hex");
  let mcp;
  if (config.tools.length) {
    const { connectMcp } = await import("./dsh-mcp.mjs");
    mcp = await connectMcp(config);
  }
  const tools = [...(config.callbackTools ?? []), ...config.tools];
  const stream = config.capabilities.includes("stream");
  const messages = new Map(),
    ended = new Map(),
    visible = new Set();
  const outcomes = new Map();
  let root;
  function finish(seq) {
    if (!messages.has(seq) || !ended.has(seq)) return;
    const messageId = ended.get(seq);
    const text = messages.get(seq);
    ended.delete(seq);
    messages.delete(seq);
    if (text || visible.has(messageId))
      out.event("message.completed", { messageId, role: "assistant", text });
    visible.delete(messageId);
  }
  function frame(f) {
    if (f.sessionId !== root) return;
    const messageId = "dsh-" + f.attemptId;
    if (typeof f.text === "string" && f.text) {
      visible.add(messageId);
      out.event("message.delta", {
        messageId,
        role: "assistant",
        text: f.text,
      });
    } else if (f.outcome?.eventType === "assistant/message") {
      ended.set(f.outcome.seq, messageId);
      finish(f.outcome.seq);
    } else if (f.outcome && visible.delete(messageId)) {
      // The native attempt was abandoned or retried without a committed message.
      out.event("message.completed", {
        messageId,
        role: "assistant",
        text: "",
      });
    }
  }
  const server = createServer(async (req, res) => {
    if (
      req.method !== "POST" ||
      req.headers.authorization !== "Bearer " + token
    ) {
      res.writeHead(403).end();
      return;
    }
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 2 * 1024 * 1024) throw Error("Frame exceeds limit");
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      let result = {};
      if (req.url === "/catalog") result = { tools, stream };
      else if (req.url === "/frames" && stream) {
        for (const f of body.frames) frame(f);
      } else if (
        req.url === "/call" &&
        root &&
        typeof body.callId === "string" &&
        tools.some((t) => t.name === body.tool)
      ) {
        result = config.tools.some((t) => t.name === body.tool)
          ? await mcp.invoke(body.tool, body.input)
          : await out.ask("tool", {
              callId: body.callId,
              tool: body.tool,
              input: body.input,
            });
        outcomes.set(body.callId, result.status);
      } else {
        res.writeHead(404).end();
        return;
      }
      res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify(result));
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise((ok, fail) => {
    server.once("error", fail);
    server.listen(0, "127.0.0.1", ok);
  }).catch(async (error) => {
    await mcp?.close();
    throw error;
  });
  return {
    env: {
      AGENT_KERNEL_DSH_PORT: String(server.address().port),
      AGENT_KERNEL_DSH_TOKEN: token,
    },
    bind(id) {
      root = id;
    },
    toolStatus(id, errored) {
      const status = outcomes.get(id);
      outcomes.delete(id);
      if (status === "denied" || status === "unknown" || status === "failed")
        return status;
      return errored ? "failed" : "succeeded";
    },
    completed(seq, text) {
      if (!stream) {
        if (text)
          out.event("message.completed", {
            messageId: "dsh-" + seq,
            role: "assistant",
            text,
          });
        return;
      }
      messages.set(seq, text);
      finish(seq);
    },
    verify() {
      if (messages.size || ended.size)
        throw Error("Native stream settlement incomplete");
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await mcp?.close();
    },
  };
}

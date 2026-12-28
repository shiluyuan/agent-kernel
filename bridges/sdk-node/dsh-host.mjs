import { createServer } from "node:http";
import { randomBytes, randomUUID } from "node:crypto";

// Each execution owns its HTTP callbacks and the join between stream attempts
// and committed assistant events. DSH sequence numbers are session-local.
function createRoute(out, stream, mcp) {
  const messages = new Map(),
    ended = new Map(),
    visible = new Set(),
    injections = new Map();
  const outcomes = new Map();
  const startedTools = new Set();
  const completedTools = new Set();
  const monitoring = new Set();
  let cancelled = false;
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
  return {
    key: randomUUID(),
    get cancelled() {
      return cancelled;
    },
    monitor(res) {
      if (cancelled) return { cancel: true };
      return new Promise((resolve) => {
        const timer = setTimeout(done, 25000);
        function done() {
          monitoring.delete(done);
          clearTimeout(timer);
          res.off("close", done);
          resolve({ cancel: cancelled });
        }
        res.once("close", done);
        monitoring.add(done);
      });
    },
    cancel() {
      cancelled = true;
      for (const notify of monitoring) notify();
    },
    frame(f) {
      if (cancelled) return;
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
        out.event("message.completed", {
          messageId,
          role: "assistant",
          text: "",
        });
      }
    },
    async call({ callId, tool, input }, remote) {
      if (cancelled) throw Error("Inactive callback");
      if (!startedTools.has(callId)) {
        startedTools.add(callId);
        out?.event?.("tool.started", { callId, name: tool, input });
      }
      try {
        const result = remote
          ? await mcp.invoke(tool, input)
          : await out.ask("tool", { callId, tool, input });
        outcomes.set(callId, result.status);
        return result;
      } catch (error) {
        if (!completedTools.has(callId)) {
          completedTools.add(callId);
          out?.event?.("tool.completed", {
            callId,
            name: tool,
            status: "failed",
            output: error instanceof Error ? error.message.slice(0, 512) : "Tool failed",
          });
        }
        throw error;
      }
    },
    toolStatus(id, errored) {
      const status = outcomes.get(id);
      outcomes.delete(id);
      if (status === "denied" || status === "unknown" || status === "failed")
        return status;
      return errored ? "failed" : "succeeded";
    },
    completeTool(id) {
      if (completedTools.has(id)) return false;
      completedTools.add(id);
      return true;
    },
    inject(item) {
      if (
        !item ||
        typeof item.clientRequestId !== "string" ||
        !item.clientRequestId ||
        typeof item.text !== "string" ||
        !item.text.trim()
      )
        throw Error("Invalid prompt injection");
      if (!injections.has(item.clientRequestId))
        injections.set(item.clientRequestId, {
          clientRequestId: item.clientRequestId,
          text: item.text,
        });
      return { state: "deferred" };
    },
    injectionStep() {
      return [...injections.values()];
    },
    async applyInjections(clientRequestIds) {
      if (cancelled || !Array.isArray(clientRequestIds))
        throw Error("Invalid prompt injection receipt");
      for (const id of clientRequestIds) {
        if (injections.delete(id)) await out.injection?.(id, "accepted");
      }
      return { state: "applied" };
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
  };
}

async function connect(config) {
  if (!config.tools.length) return;
  const { connectMcp } = await import("./dsh-mcp.mjs");
  return connectMcp(config);
}

export async function openHost(config, out, pooled = false) {
  const token = randomBytes(32).toString("hex");
  const mcp = pooled ? undefined : await connect(config);
  const tools = [...(config.callbackTools ?? []), ...config.tools];
  const stream = config.capabilities.includes("stream");
  const routes = new Map();
  function lookup(body) {
    if (!pooled && body.sessionId === undefined)
      return routes.values().next().value;
    const route = routes.get(body.sessionId);
    return !pooled || route?.key === body.key ? route : undefined;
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
      const route = lookup(body);
      let result = {};
      if (req.url === "/catalog") result = { tools, stream, pooled };
      else if (pooled && req.url === "/bind") {
        const target = routes.get(body.sessionId);
        if (!target) throw Error("Inactive session");
        result = { key: target.key, cancel: target.cancelled };
      } else if (pooled && req.url === "/monitor" && route) {
        result = await route.monitor(res);
      } else if (req.url === "/frames" && stream) {
        for (const f of body.frames) lookup(f)?.frame(f);
      } else if (req.url === "/v1/inject/step") {
        const injectionRoute = routes.get(body.sessionId);
        if (!injectionRoute || (pooled && injectionRoute.key !== body.key)) {
          res.writeHead(404).end();
          return;
        }
        result = injectionRoute.injectionStep();
      } else if (req.url === "/v1/inject/apply") {
        const injectionRoute = routes.get(body.sessionId);
        if (!injectionRoute || (pooled && injectionRoute.key !== body.key)) {
          res.writeHead(404).end();
          return;
        }
        result = await injectionRoute.applyInjections(body.clientRequestIds);
      } else if (
        req.url === "/call" &&
        route &&
        typeof body.callId === "string" &&
        tools.some((t) => t.name === body.tool)
      ) {
        result = await route.call(
          body,
          config.tools.some((t) => t.name === body.tool),
        );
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
      AGENT_KERNEL_DSH_INJECT_PORT: String(server.address().port),
      AGENT_KERNEL_DSH_INJECT_TOKEN: token,
    },
    async bind(id, output = out) {
      const client = pooled ? await connect(config) : mcp;
      const route = createRoute(output, stream, client);
      route.release = async () => {
        routes.delete(id);
        route.cancel();
        if (pooled) await client?.close();
      };
      routes.set(id, route);
      return route;
    },
    async close() {
      server.closeAllConnections();
      server.close();
      await Promise.allSettled(
        [...routes.values()].map((route) => route.release()),
      );
      await mcp?.close();
    },
  };
}

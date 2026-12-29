import { createHmac, randomUUID } from "node:crypto";

// Responses and chat completions use the same stable routing key. Scope it
// to the operator credential and conversation, never to a worker or tool turn.
export function isOpenCodeGo(endpoint) {
  return (
    endpoint.origin === "https://opencode.ai" &&
    /^\/(?:inference|zen)\/go\/(?:(?:openai|anthropic)\/)?v1(?:\/|$)/u.test(endpoint.pathname)
  );
}

export function sessionHeaders(endpoint, credential, conversationId) {
  const url = new URL(endpoint);
  const session = () =>
    createHmac("sha256", credential)
      .update("ark:session:v1\0")
      .update(conversationId || randomUUID())
      .digest("hex");
  if (isOpenCodeGo(url)) return { "x-opencode-session": session() };
  // A local model gateway may forward to several providers. It only receives
  // an opaque ID. Never expose it to unrelated remote endpoints.
  if (["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))
    return { "x-ark-session": session() };
  return {};
}

import { createServer } from "node:http";
import { once } from "node:events";
import { newPolicy } from "./rust-policy.mjs";
import { frame, gateway } from "./exchange.generated.mjs";

async function forward(exchange, stream, res, signal) {
  async function send(batch) {
    for (const event of batch.events) {
      signal.throwIfAborted();
      if (!res.write(frame(event))) await once(res, "drain", { signal });
    }
    if (batch.terminal) return batch.failure ?? (batch.completed ? "completed" : "INVALID_REQUEST");
  }
  for await (const chunk of stream) {
    signal.throwIfAborted();
    const result = await send(exchange.feed(chunk));
    if (result) return result;
  }
  signal.throwIfAborted();
  return send(exchange.finish());
}

// One short-lived loopback route per DSH chat turn. Keep the upstream key
// outside the bridge environment. No tools, redirects or automatic retries.
export async function openGoChat({
  baseUrl,
  credential,
  model,
  sessionId,
  signal,
  circuit,
  classify,
  deferUntil,
}) {
  const url = new URL(baseUrl);
  if (
    !isOpenCodeGo(url) ||
    !/^\/(inference|zen)\/go\/(openai\/)?v1\/?$/.test(url.pathname) ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    !credential ||
    !sessionId ||
    !model
  )
    throw Error("Invalid Go chat configuration");
  const endpoint = url.origin + url.pathname.replace(/\/$/, "") + "/responses";
  const bearer = randomUUID();
  const shutdown = new AbortController();
  let used = false,
    failure;
  const server = createServer(async (req, res) => {
    const deny = (status) => {
      if (!res.headersSent) res.writeHead(status);
      res.end();
    };
    if (
      req.method !== "POST" ||
      req.url !== "/v1/responses" ||
      req.headers.authorization !== "Bearer " + bearer
    )
      return deny(403);
    if (used) return deny(409);
    used = true;
    let exchange,
      ticket,
      result = "TRANSPORT",
      retry;
    const closed = new AbortController();
    res.once("close", () => {
      if (!res.writableEnded) closed.abort();
    });
    const timeout = AbortSignal.timeout(90000);
    const stop = AbortSignal.any([signal, closed.signal, shutdown.signal, timeout]);
    try {
      let size = 0;
      const chunks = [];
      for await (const c of req) {
        if ((size += c.length) > 1048576) return deny(413);
        chunks.push(c);
      }
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString());
        if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length))
          throw TypeError("Unexpected tool configuration");
        exchange = gateway(newPolicy(), {
          model,
          protocol: "responses",
          maxTokens: Number.MAX_SAFE_INTEGER,
          allowDone: true,
        }).prepare(body);
        // Keep the provider default when DSH did not supply an output limit.
        if (body.max_output_tokens == null) delete exchange.payload.max_output_tokens;
      } catch {
        failure = "INVALID_REQUEST";
        return deny(400);
      }
      stop.throwIfAborted();
      ticket = circuit.admit();
      if (!ticket.allowed) {
        failure = ticket.failure;
        return deny(400);
      }
      const response = await fetch(endpoint, {
        method: "POST",
        signal: stop,
        redirect: "error",
        headers: {
          authorization: "Bearer " + credential,
          "content-type": "application/json",
          accept: "text/event-stream",
          ...sessionHeaders(endpoint, credential, sessionId),
        },
        body: JSON.stringify(exchange.payload),
      });
      if (!response.ok || !response.body) {
        retry = response.headers.get("retry-after");
        if (response.status === 429 && retry && retry.length <= 128) {
          const now = Date.now();
          const at = /^\d+$/u.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
          if (Number.isFinite(at) && at > now) deferUntil?.(Math.min(at, now + 86400000));
        }
        const decoder = new TextDecoder();
        let text = "";
        if (response.body)
          for await (const chunk of response.body) {
            text += decoder.decode(chunk.subarray(0, 32768), { stream: true });
            if (text.length > 8192) break;
          }
        text += decoder.decode();
        let data;
        try {
          data = JSON.parse(text);
        } catch {
          data = text.slice(0, 2048);
        }
        failure = result = classify(response.status, data);
        return deny(400);
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      result = await forward(exchange, response.body, res, stop);
      if (result !== "completed") failure = result;
      res.end();
    } catch {
      if (timeout.aborted) failure = result = "TIMEOUT";
      else if (stop.aborted) result = "cancelled";
      else failure = result = "TRANSPORT";
      deny(400);
    } finally {
      exchange?.cancel();
      if (ticket?.allowed) ticket.finish(result, retry);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    env: {
      DSH_OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1",
      DSH_OPENAI_API_KEY: bearer,
      NO_PROXY: "127.0.0.1,localhost",
    },
    failure: () => failure,
    async close() {
      shutdown.abort();
      const end = new Promise((resolve) => server.close(resolve));
      server.closeAllConnections();
      await end;
    },
  };
}

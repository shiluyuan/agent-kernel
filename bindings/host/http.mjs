import { once } from "node:events";
import { TextDecoder } from "node:util";

const error = (code) => {
  throw Object.assign(Error(code), { code });
};
const codes = {
  DENIED: 403,
  BUSY: 409,
  STALE_LEASE: 409,
  CONFLICT: 409,
  INVALID: 400,
  INVALID_INPUT: 400,
  BAD_CURSOR: 409,
  TOO_LARGE: 413,
  CLOSED: 503,
};
function id(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
    error("INVALID");
  return value;
}
async function read(req) {
  if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json")
    error("INVALID");
  const parts = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) error("TOO_LARGE");
    parts.push(chunk);
  }
  try {
    const record = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts)),
    );
    if (record && typeof record === "object" && !Array.isArray(record))
      return record;
  } catch {}
  error("INVALID");
}

async function stream(host, scope, after, format, res) {
  const signal = new AbortController();
  res.once("close", () => signal.abort());
  await host.history(scope, { after, limit: 1 });
  if (res.destroyed) return;
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "X-Accel-Buffering": "no",
  });
  res.write(": connected\n\n");
  const ping = setInterval(() => {
    if (!res.writableNeedDrain) res.write(": heartbeat\n\n");
  }, 15000);
  try {
    for await (const page of host.pages(scope, {
      after,
      signal: signal.signal,
    })) {
      const frames =
        format === "page"
          ? [{ events: page.events, nextCursor: page.nextCursor }]
          : page.events;
      for (const frame of frames) {
        const cursor = format === "page" ? page.cursor : frame.sequence;
        if (
          !res.write(
            "id: " + cursor + "\ndata: " + JSON.stringify(frame) + "\n\n",
          )
        )
          await once(res, "drain", { signal: signal.signal });
      }
    }
  } finally {
    clearInterval(ping);
    signal.abort();
    res.end();
  }
}

// Install behind the product's origin/CSRF checks. Authentication is mandatory
// on every path. The request body never chooses an owner, engine or workspace.
export function createHostApi({ host, authenticate, backend }) {
  if (typeof authenticate !== "function")
    throw TypeError("Missing authenticate");
  return async (req, res) => {
    const reply = (status, value) =>
      res
        .writeHead(status, {
          "Content-Type": "application/json; charset=utf-8",
        })
        .end(JSON.stringify(value));
    res.setHeader("Cache-Control", "no-store");
    try {
      let ownerId;
      try {
        ownerId = await authenticate(req);
      } catch {
        error("DENIED");
      }
      if (typeof ownerId !== "string" || !ownerId.trim()) error("DENIED");
      const { pathname, searchParams } = new URL(req.url, "http://localhost");
      if (req.method === "GET" && pathname === "/sessions")
        return reply(200, { sessions: await host.sessions(ownerId), backend });
      if (req.method === "GET" && ["/history", "/events"].includes(pathname)) {
        const scope = { ownerId, sessionId: id(searchParams.get("sessionId")) };
        const raw =
          (pathname === "/events" && req.headers["last-event-id"]) ||
          searchParams.get("after") ||
          "0";
        if (
          !/^(0|[1-9][0-9]{0,15})$/.test(raw) ||
          !Number.isSafeInteger(Number(raw))
        )
          error("INVALID");
        const after = Number(raw);
        if (pathname === "/events")
          return await stream(
            host,
            scope,
            after,
            searchParams.get("format"),
            res,
          );
        return reply(200, await host.history(scope, { after }));
      }
      if (
        req.method !== "POST" ||
        !["/run", "/cancel", "/resolve"].includes(pathname)
      )
        return reply(404, { error: "NOT_FOUND" });
      const body = await read(req);
      const scope = { ownerId, sessionId: id(body.sessionId) };
      if (pathname === "/run")
        return reply(
          202,
          await host.start(scope, {
            input: body.input,
            clientRequestId: id(body.clientRequestId),
          }),
        );
      const runId = id(body.runId);
      if (pathname === "/cancel")
        return reply(200, await host.cancel(scope, runId));
      const { requestId, optionId, answers } = body;
      if (
        typeof requestId !== "string" ||
        requestId.length > 512 ||
        (optionId !== undefined && typeof optionId !== "string") ||
        (answers !== undefined &&
          (!answers ||
            typeof answers !== "object" ||
            Array.isArray(answers) ||
            !Object.values(answers).every(
              (v) =>
                typeof v === "string" ||
                (Array.isArray(v) && v.every((s) => typeof s === "string")),
            )))
      )
        error("INVALID");
      return reply(
        200,
        await host.resolve(scope, {
          runId,
          requestId,
          optionId,
          answers,
          clientRequestId: id(body.clientRequestId),
        }),
      );
    } catch (err) {
      if (res.headersSent || res.destroyed) {
        res.end();
        return;
      }
      const code = Object.hasOwn(codes, err?.code) ? err.code : "HOST_ERROR";
      reply(codes[code] ?? 500, { error: code });
    }
  };
}

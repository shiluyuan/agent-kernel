import { randomUUID } from "node:crypto";
import { once } from "node:events";
const pending = new Map();
let state = "initial",
  driver,
  executing;
let flushing = Promise.resolve();
function send(packet) {
  const line = JSON.stringify(packet) + "\n";
  if (Buffer.byteLength(line) > 2 * 1024 * 1024)
    throw Error("SDK packet exceeds limit");
  flushing = flushing.then(async () => {
    if (!process.stdout.write(line)) await once(process.stdout, "drain");
  });
  return flushing;
}
const out = {
  event(type, data) {
    return send({ op: "event", type, data });
  },
  accepted() {
    return send({ op: "accepted" });
  },
  expire(kind, id) {
    return send({ op: "expire", kind, id });
  },
  ask(kind, data) {
    const id = data.requestId ?? randomUUID();
    if (pending.size >= 64 || pending.has(id))
      throw Error("Invalid pending SDK request");
    return new Promise((res, rej) => {
      pending.set(id, { res, rej });
      send({ op: "ask", kind, data: { ...data, requestId: id } }).catch(rej);
    });
  },
};
async function dispatch(p) {
  if (p.op === "reply") {
    const waiter = pending.get(p.id);
    if (!waiter) return;
    pending.delete(p.id);
    if (p.error) waiter.rej(Error("Request denied"));
    else waiter.res(p.data);
    return;
  }
  if (p.op === "prepare" && state === "initial" && p.version === 1) {
    state = "preparing";
    if (!["claude", "dsh"].includes(p.backend)) throw Error("Unsupported SDK");
    const { prepare } =
      p.backend === "claude"
        ? await import("./claude.mjs")
        : await import("./dsh.mjs");
    driver = await prepare(p, out);
    state = "ready";
    await send({ op: "ready", version: 1, sessionId: driver.sessionId });
    return;
  }
  if (p.op === "run" && state === "ready") {
    state = "running";
    executing = (async () => {
      try {
        const outcome = await driver.run(p.input, p.attachments ?? []);
        await driver.close();
        await send({ op: "end", outcome });
      } catch {
        await send({ op: "error", message: "Native SDK execution failed" });
      }
    })();
    return;
  }
  throw Error("Invalid SDK bridge state");
}
try {
  let tail = Buffer.alloc(0);
  for await (const bytes of process.stdin) {
    const all = Buffer.concat([tail, bytes]);
    let from = 0,
      at;
    while ((at = all.indexOf(10, from)) >= 0) {
      if (at - from > 2 * 1024 * 1024) throw Error("Input frame exceeds limit");
      await dispatch(JSON.parse(all.toString("utf8", from, at)));
      from = at + 1;
    }
    tail = all.subarray(from);
    if (tail.length > 2 * 1024 * 1024) throw Error("Input frame exceeds limit");
  }
} catch {
  await send({
    op: "error",
    message: "SDK bridge could not initialize or parse request",
  });
} finally {
  for (const waiter of pending.values()) waiter.rej(Error("Worker closed"));
  await driver?.close();
  await executing;
  await flushing;
}

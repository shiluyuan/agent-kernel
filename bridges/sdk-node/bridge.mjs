import { once } from "node:events";
import { createChannel } from "./bridge-channel.mjs";
import { createPool } from "./pool.mjs";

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

function single() {
  const { reply, out, close } = createChannel(send);
  let driver, executing;
  return {
    async dispatch(p) {
      if (p.op === "reply") return reply(p);
      if (p.op === "prepare" && !driver && p.version === 1) {
        if (!["claude", "dsh"].includes(p.backend))
          throw Error("Unsupported SDK");
        const { prepare } =
          p.backend === "claude"
            ? await import("./claude.mjs")
            : await import("./dsh.mjs");
        driver = await prepare(p, out);
        return send({ op: "ready", version: 1, sessionId: driver.sessionId });
      }
      if (p.op === "inject") {
        if (!driver || typeof driver.injectPrompt !== "function")
          return send({
            op: "injection",
            clientRequestId: p.clientRequestId,
            state: "rejected",
          });
        try {
          const result = await driver.injectPrompt(p.input, p.clientRequestId);
          return send({
            op: "injection",
            clientRequestId: p.clientRequestId,
            state: result?.state ?? "deferred",
          });
        } catch {
          return send({
            op: "injection",
            clientRequestId: p.clientRequestId,
            state: "rejected",
          });
        }
      }
      if (p.op !== "run" || !driver || executing)
        throw Error("Invalid SDK bridge state");
      executing = (async () => {
        try {
          const outcome = await driver.run(p.input, p.attachments ?? []);
          await driver.close();
          await send({ op: "end", outcome });
        } catch {
          await send({ op: "error", message: "Native SDK execution failed" });
        }
      })();
    },
    async close() {
      close();
      await driver?.close();
      await executing;
    },
  };
}

const pooled = process.env.AGENT_KERNEL_RUNTIME_POOL === "1";
const bridge = pooled ? createPool(send) : single();
try {
  let tail = Buffer.alloc(0);
  for await (const bytes of process.stdin) {
    const all = Buffer.concat([tail, bytes]);
    let from = 0,
      at;
    while ((at = all.indexOf(10, from)) >= 0) {
      if (at - from > 2 * 1024 * 1024) throw Error("Input frame exceeds limit");
      await bridge.dispatch(JSON.parse(all.toString("utf8", from, at)));
      from = at + 1;
    }
    tail = all.subarray(from);
    if (tail.length > 2 * 1024 * 1024) throw Error("Input frame exceeds limit");
  }
} catch {
  if (!pooled)
    await send({
      op: "error",
      message: "SDK bridge could not initialize or parse request",
    });
  else process.exitCode = 1;
} finally {
  await bridge.close();
  await flushing;
}

import { once } from "node:events";
import { adapter, createChannel, type BridgeOutput } from "./bridge-channel.mjs";

type Packet = Record<string, unknown>;
type Driver = {
  sessionId: string;
  run(input: unknown, attachments: unknown[]): Promise<unknown>;
  close(): Promise<void> | void;
};
type Channel = {
  reply(packet: Packet): unknown;
  out: BridgeOutput;
  inject(driver: Driver | undefined, packet: Packet): Promise<unknown>;
  close(): void;
};
type Bridge = {
  dispatch(packet: Packet): Promise<unknown> | unknown;
  close(): Promise<void>;
};

let flushing = Promise.resolve();
function send(packet: Packet): Promise<void> {
  const line = JSON.stringify(packet) + "\n";
  if (Buffer.byteLength(line) > 2 * 1024 * 1024)
    throw Error("SDK packet exceeds limit");
  flushing = flushing.then(async () => {
    if (!process.stdout.write(line)) await once(process.stdout, "drain");
  });
  return flushing;
}

function single(): Bridge {
  const { reply, out, inject, close } = createChannel(send) as Channel;
  let driver: Driver | undefined;
  let executing: Promise<void> | undefined;
  return {
    async dispatch(p: Packet) {
      if (p.op === "reply") return reply(p);
      if (p.op === "prepare" && !driver) {
        const { prepare } = await adapter(p as Parameters<typeof adapter>[0]);
        const active = await prepare(p, out);
        driver = active;
        return send({ op: "ready", version: 1, sessionId: active.sessionId });
      }
      if (p.op === "inject") return inject(driver, p);
      if (p.op !== "run" || !driver || executing)
        throw Error("Invalid SDK bridge state");
      executing = (async () => {
        try {
          const outcome = await driver.run(
            p.input,
            Array.isArray(p.attachments) ? p.attachments : [],
          );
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
const bridge: Bridge = pooled
  ? ((await import("./pool.mjs")).createPool(send) as unknown as Bridge)
  : single();
try {
  let tail = Buffer.alloc(0);
  for await (const bytes of process.stdin) {
    const all = Buffer.concat([tail, bytes]);
    let from = 0,
      at;
    while ((at = all.indexOf(10, from)) >= 0) {
      if (at - from > 2 * 1024 * 1024) throw Error("Input frame exceeds limit");
      await bridge.dispatch(JSON.parse(all.toString("utf8", from, at)) as Packet);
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

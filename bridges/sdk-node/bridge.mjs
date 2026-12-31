// @ts-nocheck
import { once } from "node:events";
import { adapter, createChannel } from "./bridge-channel.mjs";
let flushing = Promise.resolve();
function send(packet) {
    const line = JSON.stringify(packet) + "\n";
    if (Buffer.byteLength(line) > 2 * 1024 * 1024)
        throw Error("SDK packet exceeds limit");
    flushing = flushing.then(async () => {
        if (!process.stdout.write(line))
            await once(process.stdout, "drain");
    });
    return flushing;
}
function single() {
    const { reply, out, inject, close } = createChannel(send);
    let driver, executing;
    return {
        async dispatch(p) {
            if (p.op === "reply")
                return reply(p);
            if (p.op === "prepare" && !driver) {
                const { prepare } = await adapter(p);
                driver = await prepare(p, out);
                return send({ op: "ready", version: 1, sessionId: driver.sessionId });
            }
            if (p.op === "inject")
                return inject(driver, p);
            if (p.op !== "run" || !driver || executing)
                throw Error("Invalid SDK bridge state");
            executing = (async () => {
                try {
                    const outcome = await driver.run(p.input, p.attachments ?? []);
                    await driver.close();
                    await send({ op: "end", outcome });
                }
                catch {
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
const bridge = pooled ? (await import("./pool.mjs")).createPool(send) : single();
try {
    let tail = Buffer.alloc(0);
    for await (const bytes of process.stdin) {
        const all = Buffer.concat([tail, bytes]);
        let from = 0, at;
        while ((at = all.indexOf(10, from)) >= 0) {
            if (at - from > 2 * 1024 * 1024)
                throw Error("Input frame exceeds limit");
            await bridge.dispatch(JSON.parse(all.toString("utf8", from, at)));
            from = at + 1;
        }
        tail = all.subarray(from);
        if (tail.length > 2 * 1024 * 1024)
            throw Error("Input frame exceeds limit");
    }
}
catch {
    if (!pooled)
        await send({
            op: "error",
            message: "SDK bridge could not initialize or parse request",
        });
    else
        process.exitCode = 1;
}
finally {
    await bridge.close();
    await flushing;
}

import { isDeepStrictEqual } from "node:util";
import { createChannel } from "./bridge-channel.mjs";

// Process configuration is immutable. Rust scopes the process to one trust
// boundary. Refuse accidental changes even if a caller bypasses that check.
function profile({ nativeSessionId, capabilities, ...rest }) {
  return {
    ...rest,
    capabilities: capabilities.filter((v) => v !== "native-resume").sort(),
  };
}
async function start(p) {
  const { openRuntime } =
    p.backend === "dsh"
      ? await import("./dsh.mjs")
      : await import("./claude.mjs");
  return openRuntime(p, true);
}

export function createPool(send) {
  const lanes = new Map();
  let config,
    runtime,
    draining = false;
  function launch(channel, p) {
    const lane = { state: "preparing", failed: false };
    const write = (frame) =>
      lane.releasing ? Promise.resolve() : send({ channel, frame });
    lane.port = createChannel(write);
    lanes.set(channel, lane);
    function fail() {
      lane.state = "ended";
      lane.failed = true;
      return write({ op: "error", message: "Native SDK execution failed" });
    }
    lane.task = (async () => {
      if (draining || p.version !== 1 || !["claude", "dsh"].includes(p.backend))
        throw Error("Invalid SDK runtime");
      const requested = profile(p);
      if (config && !isDeepStrictEqual(config, requested))
        throw Error("Runtime profile mismatch");
      config ??= requested;
      runtime ??= start(p);
      const sdk = await runtime;
      if (lane.releasing) return;
      lane.driver = await sdk.acquire(p, lane.port.out);
      lane.state = "ready";
      await write({
        op: "ready",
        version: 1,
        sessionId: lane.driver.sessionId,
      });
    })().catch(fail);
    lane.run = (packet) => {
      if (lane.state !== "ready") return fail();
      lane.state = "running";
      lane.task = (async () => {
        const outcome = await lane.driver.run(
          packet.input,
          packet.attachments ?? [],
        );
        lane.state = "ended";
        await write({ op: "end", outcome });
      })().catch(fail);
    };
  }

  // Release runs independently of the input reader. A blocked turn must never
  // prevent peers from receiving tool replies, cancellations or new input.
  async function release(channel, lane, cancel) {
    lane.port.close();
    let timer;
    const settle = async () => {
      if (lane.state === "running") {
        if (!cancel) throw Error("Active execution");
        await lane.driver.cancel();
      }
      await lane.task;
      await lane.driver?.release();
      return !lane.failed;
    };
    let clean = false;
    try {
      clean = await Promise.race([
        settle(),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve(false), 5500);
        }),
      ]);
    } catch {
      clean = false;
    } finally {
      clearTimeout(timer);
      if (!clean) draining = true;
      lanes.delete(channel);
    }
    await send({ channel, frame: { op: "released", clean } });
  }

  return {
    dispatch({ channel, frame }) {
      if (
        typeof channel !== "string" ||
        !channel ||
        channel.length > 256 ||
        !frame
      )
        throw Error("Invalid SDK envelope");
      const lane = lanes.get(channel);
      if (frame.op === "release") {
        // Rust may cancel before sending prepare.
        if (!lane)
          return send({ channel, frame: { op: "released", clean: true } });
        lane.releasing ??= release(channel, lane, frame.cancel);
        return;
      }
      if (frame.op === "reply") return lane?.port.reply(frame);
      if (lane?.releasing) return;
      if (frame.op === "prepare" && !lane && lanes.size < 32) {
        launch(channel, frame);
        return;
      }
      if (lane && frame.op === "run") return lane.run(frame);
      return send({
        channel,
        frame: { op: "error", message: "Invalid SDK channel state" },
      });
    },
    async close() {
      draining = true;
      for (const lane of lanes.values()) lane.port.close();
      const sdk = await runtime?.catch(() => null);
      await sdk?.close();
    },
  };
}

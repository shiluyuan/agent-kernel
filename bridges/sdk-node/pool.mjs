import { isDeepStrictEqual } from "node:util";
import { HandoffInterrupted } from "./dsh-handoff.mjs";
import { createChannel } from "./bridge-channel.mjs";

// Process configuration is immutable. Rust scopes the process to one trust
// boundary. Refuse accidental changes even if a caller bypasses that check.
function profile({ nativeSessionId, capabilities, ...rest }) {
  return {
    ...rest,
    capabilities: capabilities.filter((v) => v !== "native-resume").sort(),
  };
}
async function start(p, retire) {
  const { openRuntime } =
    p.backend === "dsh"
      ? await import("./dsh.mjs")
      : await import("./claude.mjs");
  return openRuntime(p, true, retire);
}

export function createPool(send) {
  const lanes = new Map();
  let config,
    runtime,
    draining = false;
  function launch(channel, p) {
    const lane = {
      state: "preparing",
      failed: false,
      admission: new AbortController(),
    };
    const write = (frame) =>
      lane.releasing ? Promise.resolve() : send({ channel, frame });
    lane.port = createChannel(write);
    lanes.set(channel, lane);
    function fail(error) {
      // A refused handoff never entered the engine. Its release is known
      // clean and must not quarantine an unrelated active sibling.
      lane.failed = !(
        lane.state === "preparing" && error instanceof HandoffInterrupted
      );
      lane.state = "ended";
      return write({ op: "error", message: "Native SDK execution failed" });
    }
    lane.task = (async () => {
      if (draining || p.version !== 1 || !["claude", "dsh"].includes(p.backend))
        throw Error("Invalid SDK runtime");
      const requested = profile(p);
      if (config && !isDeepStrictEqual(config, requested))
        throw Error("Runtime profile mismatch");
      config ??= requested;
      runtime ??= start(p, () => {
        draining = true;
        return send({ retire: true });
      });
      const sdk = await runtime;
      if (lane.releasing) return;
      lane.driver = await sdk.acquire(p, lane.port.out, lane.admission.signal);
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
    lane.inject = async (packet) => {
      if (!lane.driver || !["ready", "running"].includes(lane.state))
        return write({
          op: "injection",
          clientRequestId: packet.clientRequestId,
          state: "rejected",
        });
      if (typeof lane.driver.injectPrompt !== "function")
        return write({
          op: "injection",
          clientRequestId: packet.clientRequestId,
          state: "rejected",
        });
      try {
        const result = await lane.driver.injectPrompt(
          packet.input,
          packet.clientRequestId,
        );
        await write({
          op: "injection",
          clientRequestId: packet.clientRequestId,
          state: result?.state ?? "deferred",
        });
      } catch {
        await write({
          op: "injection",
          clientRequestId: packet.clientRequestId,
          state: "rejected",
        });
      }
    };
  }

  // Release runs independently of the input reader. A blocked turn must never
  // prevent peers from receiving tool replies, cancellations or new input.
  async function release(channel, lane, cancel) {
    lane.admission.abort();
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
      if (lane && frame.op === "inject") return lane.inject(frame);
      return send({
        channel,
        frame: { op: "error", message: "Invalid SDK channel state" },
      });
    },
    async close() {
      draining = true;
      for (const lane of lanes.values()) {
        lane.admission.abort();
        lane.port.close();
      }
      const sdk = await runtime?.catch(() => null);
      await sdk?.close();
    },
  };
}

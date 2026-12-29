// The host and the standalone package use the same Rust exchange ABI.
import { randomUUID } from "node:crypto";

const encoder = new TextEncoder(),
  decoder = new TextDecoder("utf-8", { fatal: true });
const empty = new Uint8Array();
export function run(api, op, arg = empty) {
  const input = arg instanceof Uint8Array ? arg : encoder.encode(JSON.stringify(arg));
  const start = api.input(input.byteLength);
  if (!start) throw Error("Oversized gateway input");
  new Uint8Array(api.memory.buffer, start, input.byteLength).set(input);
  const ptr = api.run(op);
  if (!ptr) throw Error("Invalid gateway request");
  return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, ptr, api.length())));
}

export function reader(api, onClose) {
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      onClose();
    }
  }
  function read(op, bytes) {
    if (closed) throw Error("Closed gateway stream");
    try {
      const result = run(api, op, bytes);
      if (result.terminal) close();
      return result;
    } catch (error) {
      close();
      // An oversized chunk may fail before entering Rust. Allow a fresh
      // exchange to start without inheriting this decoder's partial frame.
      run(api, 5);
      throw error;
    }
  }
  return {
    feed: (bytes) => read(2, typeof bytes === "string" ? encoder.encode(bytes) : bytes),
    finish: () => read(3),
    cancel() {
      if (!closed) {
        close();
        run(api, 5);
      }
    },
  };
}
export function gateway(api, route) {
  run(api, 0, { seed: randomUUID(), route });
  let active = false;
  return {
    prepare(body, tools = [], instructions = "", buffered = false) {
      if (active) throw Error("Gateway exchange in progress");
      const payload = run(api, 1, { body, tools, instructions, buffered });
      active = true;
      return {
        payload,
        ...reader(api, () => {
          active = false;
        }),
      };
    },
  };
}
// Framing is emitted after kernel validation. Consumers can instead process
// the public event objects directly without a second JSON parse.
export function frame(event) {
  return event === null
    ? "data: [DONE]\n\n"
    : "event: " + event.type + "\ndata: " + JSON.stringify(event) + "\n\n";
}

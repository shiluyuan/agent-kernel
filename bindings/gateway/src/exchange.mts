// Generated from src/exchange.mts. Do not edit this compiled copy.
// The host and the standalone package use the same Rust exchange ABI.
import { randomUUID } from "node:crypto";

export interface GatewayApi {
  readonly memory: WebAssembly.Memory;
  input(size: number): number;
  run(op: number): number;
  length(): number;
  interval(units: number): number;
}

export interface StreamBatch {
  readonly terminal?: boolean;
  readonly [key: string]: unknown;
}

type StreamBytes = Uint8Array | string;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const empty = new Uint8Array();

export function run(api: GatewayApi, op: number, arg: unknown = empty): unknown {
  const input = arg instanceof Uint8Array ? arg : encoder.encode(JSON.stringify(arg));
  const start = api.input(input.byteLength);
  if (!start) throw Error("Oversized gateway input");
  new Uint8Array(api.memory.buffer, start, input.byteLength).set(input);
  const ptr = api.run(op);
  if (!ptr) throw Error("Invalid gateway request");
  return JSON.parse(decoder.decode(new Uint8Array(api.memory.buffer, ptr, api.length())));
}

export function reader(api: GatewayApi, onClose: () => void) {
  let closed = false;
  function close() {
    if (!closed) {
      closed = true;
      onClose();
    }
  }
  function read(op: number, bytes?: Uint8Array) {
    if (closed) throw Error("Closed gateway stream");
    try {
      const result = run(api, op, bytes) as StreamBatch;
      if (result.terminal === true) close();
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
    feed(bytes: StreamBytes) {
      return read(2, typeof bytes === "string" ? encoder.encode(bytes) : bytes);
    },
    finish() {
      return read(3);
    },
    cancel() {
      if (!closed) {
        close();
        run(api, 5);
      }
    },
  };
}

export function gateway(api: GatewayApi, route: Record<string, unknown>) {
  run(api, 0, { seed: randomUUID(), route });
  let active = false;
  return {
    prepare(body: object, tools: readonly object[] = [], instructions = "", buffered = false) {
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
export function frame(event: unknown) {
  return event === null
    ? "data: [DONE]\n\n"
    : "event: " + (event as { type: string }).type + "\ndata: " + JSON.stringify(event) + "\n\n";
}

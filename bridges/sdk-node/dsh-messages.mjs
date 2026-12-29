import { createDecider } from "../../bindings/host/rust-policy.mjs";
import { field, tag } from "./bridge-channel.mjs";

// DSH sequence numbers are session-local. Even a warm session gets a
// fresh pair of callback and session-event inputs on every execution.
export function createMessages(out, stream) {
  const decide = createDecider("settlement");
  function emit(op, data) {
    const event = decide(op, data);
    if (event) out.event(...event);
  }
  return {
    frame(f) {
      const attemptId = field(f.attemptId);
      if (typeof f.text === "string") return emit("dsh.delta", { attemptId, text: f.text });
      const { kind, eventType, seq } = f.outcome ?? {};
      emit("dsh.end", {
        attemptId,
        kind: tag(kind),
        eventType: tag(eventType),
        seq: Number.isSafeInteger(seq) ? seq : undefined,
      });
    },
    completed(seq, text) {
      emit(stream ? "dsh.message" : "dsh.direct", {
        seq: Number.isSafeInteger(seq) ? seq : undefined,
        text,
      });
    },
    verify() {
      if (!decide("verify")) throw Error("Native stream settlement incomplete");
    },
    cancel() {
      decide("cancel");
    },
  };
}

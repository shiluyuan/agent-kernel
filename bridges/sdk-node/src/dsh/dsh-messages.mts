import { field, tag, settlement, type BridgeOutput } from "../bridge-channel.mjs";
type DshFrame = { attemptId?: unknown; text?: unknown; outcome?: { kind?: unknown; eventType?: unknown; seq?: unknown } };

// DSH sequence numbers are session-local. Even a warm session gets a
// fresh pair of callback and session-event inputs on every execution.
export function createMessages(out: BridgeOutput, stream: boolean): any {
  const { accept, emit, finish, cancel, notice } = settlement(out, "dsh");
  return {
    accept, cancel, notice,
    verify: (reason = "completed") => finish(reason),
    frame(f: DshFrame) {
      const attemptId = field(f.attemptId);
      if (typeof f.text === "string") return emit("delta", { attemptId, text: f.text });
      const { kind, eventType, seq } = f.outcome ?? {};
      emit("end", {
        attemptId,
        kind: tag(kind),
        eventType: tag(eventType),
        seq: Number.isSafeInteger(seq) ? seq : undefined,
      });
    },
    completed(seq: unknown, text: string) {
      emit(stream ? "message" : "direct", {
        seq: Number.isSafeInteger(seq) ? seq : undefined,
        text,
      });
    },
  };
}

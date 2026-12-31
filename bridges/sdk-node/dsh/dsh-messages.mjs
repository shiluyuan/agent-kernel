import { field, tag, settlement } from "../bridge-channel.mjs";
// DSH sequence numbers are session-local. Even a warm session gets a
// fresh pair of callback and session-event inputs on every execution.
export function createMessages(out, stream) {
    const { accept, emit, finish, cancel, notice } = settlement(out, "dsh");
    return {
        accept, cancel, notice,
        verify: (reason = "completed") => finish(reason),
        frame(f) {
            const attemptId = field(f.attemptId);
            if (typeof f.text === "string")
                return emit("delta", { attemptId, text: f.text });
            const { kind, eventType, seq } = f.outcome ?? {};
            emit("end", {
                attemptId,
                kind: tag(kind),
                eventType: tag(eventType),
                seq: Number.isSafeInteger(seq) ? seq : undefined,
            });
        },
        completed(seq, text) {
            emit(stream ? "message" : "direct", {
                seq: Number.isSafeInteger(seq) ? seq : undefined,
                text,
            });
        },
    };
}

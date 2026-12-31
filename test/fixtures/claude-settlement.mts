// Replace only the vendor import. Each prompt is a script of projected
// packets, consumed by the same long-lived iterator as a pooled SDK query.
export function getSessionInfo() { throw Error("unexpected resume"); }
export function query({ prompt, options }) {
  async function* packets() {
    for await (const input of prompt) {
      for (const packet of input.message.content)
        yield { session_id: options.sessionId, ...packet };
      yield { type: "result", subtype: "success", stop_reason: "end_turn" };
    }
  }
  return Object.assign(packets(), {
    initializationResult: () => ({}), close() {}, interrupt() {},
  });
}

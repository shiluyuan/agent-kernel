import { randomUUID } from "node:crypto";

// Callback identities are local to a Rust execution, including on a warm runtime.
export function createChannel(send) {
  const pending = new Map();
  let closed = false;
  function reply(p) {
    const waiter = pending.get(p.id);
    if (!waiter) return;
    pending.delete(p.id);
    if (p.error) waiter.reject(Error("Request denied"));
    else waiter.resolve(p.data);
  }
  return {
    reply,
    close() {
      closed = true;
      for (const waiter of pending.values())
        waiter.reject(Error("Worker closed"));
      pending.clear();
    },
    out: {
      dsh(sessionId, type, data) {
        return send({ op: "dsh.notice", sessionId, type, data });
      },
      event(type, data) {
        return send({ op: "event", type, data });
      },
      injection(clientRequestId, state) {
        return send({ op: "injection", clientRequestId, state });
      },
      accepted() {
        return send({ op: "accepted" });
      },
      expire(kind, id) {
        reply({ id, error: true });
        return send({ op: "expire", kind, id });
      },
      async ask(kind, data) {
        const id = data.requestId ?? randomUUID();
        if (closed || pending.size >= 64 || pending.has(id))
          throw Error("Invalid pending SDK request");
        const waiter = Promise.withResolvers();
        pending.set(id, waiter);
        try {
          send({ op: "ask", kind, data: { ...data, requestId: id } }).catch(
            waiter.reject,
          );
          return await waiter.promise;
        } finally {
          if (pending.get(id) === waiter) pending.delete(id);
        }
      },
    },
  };
}

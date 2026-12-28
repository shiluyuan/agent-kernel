import { sessionKinds, sessionOnly, version } from "./protocol.generated.mjs";

export function validateSource(event, binding) {
  if (event.eventVersion !== version)
    throw Error("Unsupported runtime event version");
  if (
    event.executionId !== binding.executionId ||
    event.epoch !== binding.epoch ||
    event.sessionId !== binding.sessionId ||
    !(event.scope === "run"
      ? event.runId === binding.runId && !sessionOnly.includes(event.type)
      : event.scope === "session" &&
        event.runId === null &&
        sessionKinds.includes(event.type))
  )
    throw Error("Unexpected runtime event scope");
  const seq = event.runtimeSequence;
  if (
    typeof seq !== "string" ||
    !/^[1-9][0-9]{0,19}$/.test(seq) ||
    BigInt(seq) > 18446744073709551615n
  )
    throw Error("Invalid runtime sequence");
  return BigInt(seq);
}

export function bindSource(current, { sessionId, runId, executionId, epoch }) {
  if (
    [sessionId, runId, executionId, epoch].some(
      (v) => typeof v !== "string" || !v.trim(),
    )
  )
    throw Error("Invalid execution identity");
  if (
    current &&
    (current.sessionId !== sessionId ||
      current.runId !== runId ||
      current.executionId !== executionId ||
      current.epoch !== epoch)
  )
    throw Error("Worker is already bound");
  return { sessionId, runId, executionId, epoch };
}

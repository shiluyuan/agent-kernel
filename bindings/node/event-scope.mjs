import { sourceError } from "./protocol.generated.mjs";

export function validateSource(event, binding) {
  switch (sourceError(event, binding)) {
    case "version": throw Error("Unsupported runtime event version");
    case "scope": throw Error("Unexpected runtime event scope");
    case "sequence": throw Error("Invalid runtime sequence");
    default: return BigInt(event.runtimeSequence);
  }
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

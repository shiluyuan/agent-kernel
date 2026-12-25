import { bindSource, validateSource } from "./event-scope.mjs";
import { createPublicSummaryReader } from "./public-summary.mjs";

// Same vocabulary as the v1 worker. A product filter is a tap on the
// committed stream, never an instruction to drop frames before validation.
export const runtimeEventTypes = Object.freeze([
  "message.delta",
  "message.completed",
  "reasoning.delta",
  "reasoning.completed",
  "tool.input.delta",
  "tool.input.ready",
  "tool.started",
  "tool.progress",
  "tool.completed",
  "interaction.requested",
  "interaction.answered",
  "approval.requested",
  "approval.resolved",
  "interaction.expired",
  "approval.expired",
  "activity.snapshot",
  "activity.delta",
  "usage.observed",
  "execution.prepared",
  "runtime.process_bound",
  "runtime.session_bound",
  "run.input_accepted",
  "run.native_ended",
  "run.closed",
  "delegation.observed",
  "capabilities.updated",
  "session.state_observed",
  "diagnostic",
  "input.receipt",
  "prompt.injection",
  "diff.updated",
  "terminal.output",
  "run.options",
]);

export function runtimeEventFilter(selected) {
  if (
    !Array.isArray(selected) ||
    !selected.every((t) => runtimeEventTypes.includes(t))
  )
    throw new TypeError("Unknown runtime event");
  const enabled = new Set(selected);
  return (event) => enabled.has(event.type);
}

const valid = (id) => typeof id === "string" && id.trim() && id.length <= 512;
function elapsed(a, b) {
  return a !== null && b !== null && b >= a ? b - a : null;
}
const results = new Set([
  "succeeded",
  "failed",
  "denied",
  "unknown",
  "cancelled",
]);

/** One recorder per execution lease. Pass the original host observation times
 * on replay, or null. No prompt, arguments, output or summary text is stored
 * in the returned snapshot. */
export function createProcessRecorder(source, { limit = 1024 } = {}) {
  const binding = bindSource(null, source);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw new RangeError("Invalid process limit");
  const read = createPublicSummaryReader(binding);
  const rows = new Map();
  let through = 0n,
    closed = false,
    truncated = false;
  let start = null,
    end = null,
    last = null,
    accepted = false,
    ended = false;
  function observe(event, atMs = null) {
    if (
      event?.executionId !== binding.executionId ||
      event.epoch !== binding.epoch
    )
      throw new Error("Unexpected execution lease");
    const seq = validateSource(event, binding);
    if (seq <= through) return false;
    if (closed || seq !== through + 1n)
      throw new Error("Expected contiguous committed runtime events");
    if (atMs !== null && (!Number.isFinite(atMs) || atMs < 0))
      throw new RangeError("Invalid process time");
    if (atMs !== null && last !== null && atMs < last) atMs = null;
    if (atMs !== null) last = atMs;
    const summary = read(event);
    through = seq;
    if (event.scope !== "run") return true;
    const { type, data } = event;
    if (type === "run.input_accepted" && !accepted) {
      accepted = true;
      start = atMs;
    }
    if (type === "run.native_ended" || type === "run.closed") {
      if (!ended) {
        end = atMs;
        ended = true;
      }
      closed = type === "run.closed";
      for (const row of rows.values())
        if (row.status === "running") row.status = "interrupted";
      return true;
    }
    if (ended) return true;
    const tool = type === "tool.started" || type === "tool.completed";
    if (!tool && !summary) return true;
    const kind = tool ? "tool" : "reasoning";
    const id = tool ? data?.callId : data?.messageId;
    if (!valid(id)) return true;
    const key = kind + ":" + id;
    if (summary?.complete && !summary.text) {
      rows.delete(key);
      return true;
    }
    const previous = rows.get(key);
    if (previous && previous.status !== "running") return true;
    if (!previous && rows.size >= limit) {
      truncated = true;
      return true;
    }
    const complete = tool ? type === "tool.completed" : summary.complete;
    const row = previous ?? {
      id,
      kind,
      status: "running",
      startedAtMs: complete ? null : atMs,
      endedAtMs: null,
      durationMs: null,
    };
    if (complete) {
      row.status = tool
        ? results.has(data.status)
          ? data.status
          : "unknown"
        : "complete";
      row.endedAtMs = atMs;
      row.durationMs = elapsed(row.startedAtMs, atMs);
    }
    rows.set(key, row);
    return true;
  }
  function snapshot() {
    return {
      sessionId: binding.sessionId,
      runId: binding.runId,
      through: String(through),
      closed,
      truncated,
      durationMs: elapsed(start, end),
      spans: Array.from(rows.values(), (item) => ({ ...item })),
    };
  }
  return { observe, snapshot };
}

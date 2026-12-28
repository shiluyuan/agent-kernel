import { historyLimits } from "./protocol.generated.mjs";
const MAX_SEGMENTS = 4096;
const MAX_SEGMENT_BYTES = 64 * 1024;
const MAX_HISTORY_BYTES = historyLimits.maxBytes;

function object(value, name) {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new TypeError(`${name} must be an object`);
  return value;
}

function text(value, name, max = 4096) {
  if (typeof value !== "string" || value.length > max)
    throw new TypeError(`${name} must be a string of at most ${max} characters`);
  return value;
}

function id(value, name) {
  text(value, name, 256);
  if (!value.trim()) throw new TypeError(`${name} must not be empty`);
  return value;
}

function encoded(value, name, max = MAX_SEGMENT_BYTES) {
  let output;
  try {
    output = JSON.stringify(value);
  } catch {
    throw new TypeError(`${name} must be JSON serializable`);
  }
  if (output === undefined || Buffer.byteLength(output, "utf8") > max)
    throw new TypeError(`${name} is too large or not JSON serializable`);
  return output;
}

function renderSegment(segment) {
  const { kind } = segment;
  const field = (key) => id(segment[key], kind + "." + key);
  const body = (key, max) => text(segment[key], kind + "." + key, max);
  const lines = [];
  function optional(key, label, max) {
    if (segment[key] !== undefined) lines.push(label + ": " + body(key, max));
  }
  switch (kind) {
    case "message": {
      const { role, agentId } = segment;
      if (role !== "user" && role !== "assistant")
        throw new TypeError("message.role must be user or assistant");
      return { role, content: body("content", MAX_SEGMENT_BYTES),
        ...(agentId !== undefined && { agentId: id(agentId, "message.agentId") }) };
    }
    case "prompt-injection":
      return { role: "user", content: "[用户即时补充]\n" + body("content", MAX_SEGMENT_BYTES) };
    case "tool-call":
      lines.push("[工具调用]", "名称: " + field("name"), "调用 ID: " + field("callId"),
        "参数:", encoded(segment.input ?? {}, "tool-call.input"));
      break;
    case "tool-result":
      lines.push("[工具结果]", "调用 ID: " + field("callId"), "状态: " + field("status"),
        "结果:", encoded(segment.output ?? null, "tool-result.output"));
      break;
    case "approval":
      lines.push("[审批记录]", "请求 ID: " + field("requestId"), "状态: " + field("status"));
      optional("summary", "说明");
      break;
    case "file-diff":
      lines.push("[文件变更]", "路径: " + field("path"));
      if (segment.status !== undefined) lines.push("状态: " + field("status"));
      optional("summary", "摘要");
      if (segment.diff !== undefined) lines.push("差异:", body("diff", MAX_SEGMENT_BYTES));
      break;
    case "artifact":
      lines.push("[产物引用]", "引用: " + field("ref"));
      optional("label", "名称");
      optional("mediaType", "类型", 256);
      break;
    default:
      throw new TypeError("unsupported transcript segment kind: " + kind);
  }
  return { role: "assistant", content: lines.join("\n") };
}

/**
 * Convert a trusted, typed conversation transcript into the portable
 * user/assistant history accepted by every Kernel harness. Tool facts are
 * rendered as explicit assistant records so a model switch retains what
 * happened without re-executing a side effect.
 */
export function portableTranscriptToHistory(transcript) {
  if (!Array.isArray(transcript) || transcript.length > MAX_SEGMENTS)
    throw new TypeError(`transcript must contain at most ${MAX_SEGMENTS} segments`);
  const history = transcript.map((segment) => {
    object(segment, "transcript segment");
    return renderSegment(segment);
  });
  if (Buffer.byteLength(JSON.stringify(history), "utf8") > MAX_HISTORY_BYTES)
    throw new TypeError("portable transcript exceeds 256 KiB");
  return history;
}

export const portableTranscriptLimits = Object.freeze({
  maxSegments: MAX_SEGMENTS,
  maxSegmentBytes: MAX_SEGMENT_BYTES,
  maxHistoryBytes: MAX_HISTORY_BYTES,
});

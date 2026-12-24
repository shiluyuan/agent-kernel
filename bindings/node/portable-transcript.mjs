const MAX_SEGMENTS = 4096;
const MAX_SEGMENT_BYTES = 64 * 1024;
const MAX_HISTORY_BYTES = 256 * 1024;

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

function line(label, value) {
  return `${label}: ${value}`;
}

function renderSegment(segment) {
  const kind = segment.kind;
  switch (kind) {
    case "message": {
      if (segment.role !== "user" && segment.role !== "assistant")
        throw new TypeError("message.role must be user or assistant");
      const content = text(segment.content, "message.content", MAX_SEGMENT_BYTES);
      const message = { role: segment.role, content };
      if (segment.agentId !== undefined)
        message.agentId = id(segment.agentId, "message.agentId");
      return message;
    }
    case "prompt-injection":
      return {
        role: "user",
        content: `[用户即时补充]\n${text(segment.content, "prompt-injection.content", MAX_SEGMENT_BYTES)}`,
      };
    case "tool-call":
      return {
        role: "assistant",
        content: [
          "[工具调用]",
          line("名称", id(segment.name, "tool-call.name")),
          line("调用 ID", id(segment.callId, "tool-call.callId")),
          "参数:",
          encoded(segment.input ?? {}, "tool-call.input"),
        ].join("\n"),
      };
    case "tool-result":
      return {
        role: "assistant",
        content: [
          "[工具结果]",
          line("调用 ID", id(segment.callId, "tool-result.callId")),
          line("状态", id(segment.status, "tool-result.status")),
          "结果:",
          encoded(segment.output ?? null, "tool-result.output"),
        ].join("\n"),
      };
    case "approval":
      return {
        role: "assistant",
        content: [
          "[审批记录]",
          line("请求 ID", id(segment.requestId, "approval.requestId")),
          line("状态", id(segment.status, "approval.status")),
          ...(segment.summary === undefined
            ? []
            : [line("说明", text(segment.summary, "approval.summary", 4096))]),
        ].join("\n"),
      };
    case "file-diff":
      return {
        role: "assistant",
        content: [
          "[文件变更]",
          line("路径", id(segment.path, "file-diff.path")),
          ...(segment.status === undefined
            ? []
            : [line("状态", id(segment.status, "file-diff.status"))]),
          ...(segment.summary === undefined
            ? []
            : [line("摘要", text(segment.summary, "file-diff.summary", 4096))]),
          ...(segment.diff === undefined
            ? []
            : ["差异:", text(segment.diff, "file-diff.diff", MAX_SEGMENT_BYTES)]),
        ].join("\n"),
      };
    case "artifact":
      return {
        role: "assistant",
        content: [
          "[产物引用]",
          line("引用", id(segment.ref, "artifact.ref")),
          ...(segment.label === undefined
            ? []
            : [line("名称", text(segment.label, "artifact.label", 4096))]),
          ...(segment.mediaType === undefined
            ? []
            : [line("类型", text(segment.mediaType, "artifact.mediaType", 256))]),
        ].join("\n"),
      };
    default:
      throw new TypeError(`unsupported transcript segment kind: ${kind}`);
  }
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

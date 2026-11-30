import { query, getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
export async function prepare(config, out) {
  const sessionId = config.nativeSessionId ?? randomUUID(),
    abortController = new AbortController();
  const allowed = new Set(
    config.tools.map((t) => "mcp__" + t.server + "__" + t.name),
  );
  if (
    config.nativeSessionId &&
    !(await getSessionInfo(sessionId, { dir: config.cwd }))
  )
    throw Error("Claude session is unavailable in requested workspace");
  let deliver, finishInput;
  const first = new Promise((r) => {
      deliver = r;
    }),
    ended = new Promise((r) => {
      finishInput = r;
    });
  async function* prompts() {
    const text = await first;
    if (text === undefined) return;
    yield {
      type: "user",
      session_id: sessionId,
      message: { role: "user", content: text },
      parent_tool_use_id: null,
    };
    await ended;
  }
  const options = {
    cwd: config.cwd,
    env: process.env,
    model: config.model ?? undefined,
    abortController,
    ...(config.nativeSessionId ? { resume: sessionId } : { sessionId }),
    settingSources: [],
    tools: [],
    mcpServers: config.mcpServers,
    strictMcpConfig: true,
    includePartialMessages: true,
    permissionMode: "default",
    persistSession: true,
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    async canUseTool(name, input, ctx) {
      if (!allowed.has(name) || !config.capabilities.includes("approval"))
        return { behavior: "deny", message: "Tool not authorized" };
      const reply = await out.ask("approval", {
        requestId: "claude-" + ctx.toolUseID,
        callId: ctx.toolUseID,
        title: name,
        options: [
          { id: "allow", label: "Allow once", effect: "allow", scope: "once" },
          { id: "deny", label: "Deny", effect: "deny", scope: "once" },
        ],
      });
      return reply.optionId === "allow"
        ? { behavior: "allow", updatedInput: input }
        : { behavior: "deny", message: "Denied" };
    },
  };
  const queryHandle = query({ prompt: prompts(), options });
  function close() {
    deliver(undefined);
    finishInput();
    abortController.abort();
    queryHandle.close();
  }
  try {
    await queryHandle.initializationResult();
  } catch (e) {
    close();
    throw e;
  }
  return {
    sessionId,
    close,
    async run(prompt, attachments = []) {
      const blocks = attachments.map((b) =>
        b.type === "text"
          ? b
          : {
              type: "image",
              source: { type: "base64", media_type: b.mimeType, data: b.data },
            },
      );
      deliver(
        blocks.length
          ? [...(prompt ? [{ type: "text", text: prompt }] : []), ...blocks]
          : prompt,
      );
      let accepted = false,
        streamId;
      const names = new Map();
      for await (const packet of queryHandle) {
        if (packet.session_id && packet.session_id !== sessionId)
          throw Error("Claude session identity mismatch");
        if (packet.type === "system") continue;
        if (!accepted) {
          await out.accepted();
          accepted = true;
        }
        if (packet.type === "stream_event") {
          const e = packet.event;
          if (e.type === "message_start") streamId = e.message.id;
          if (
            streamId &&
            e.type === "content_block_delta" &&
            e.delta.type === "text_delta"
          )
            await out.event("message.delta", {
              messageId: streamId,
              role: "assistant",
              text: e.delta.text,
            });
        } else if (packet.type === "assistant" && !packet.parent_tool_use_id) {
          const msg = packet.message;
          if (packet.error && msg.model === "<synthetic>") {
            const code = /^[a-z_]{1,64}$/.test(packet.error)
              ? packet.error
              : "unknown";
            await out.event("diagnostic", {
              code: "claude." + code,
              severity: "error",
              message: "Claude API request failed (" + code + ").",
            });
            continue;
          }
          const blocks = msg.content.filter((b) => b.type === "text");
          if (blocks.length)
            await out.event("message.completed", {
              messageId: msg.id,
              role: "assistant",
              text: blocks.map((b) => b.text).join(""),
            });
          for (const b of msg.content)
            if (b.type === "tool_use") {
              names.set(b.id, b.name);
              await out.event("tool.input.ready", {
                callId: b.id,
                name: b.name,
                input: b.input,
              });
            }
        } else if (packet.type === "user") {
          for (const b of Array.isArray(packet.message?.content)
            ? packet.message.content
            : [])
            if (b.type === "tool_result") {
              await out.event("tool.completed", {
                callId: b.tool_use_id,
                name: names.get(b.tool_use_id) ?? "tool",
                status: b.is_error ? "failed" : "succeeded",
                output: b.content,
              });
            }
        } else if (packet.type === "result") {
          const u = packet.usage,
            counts = {};
          for (const [key, source] of [
            ["input", "input_tokens"],
            ["output", "output_tokens"],
            ["cacheRead", "cache_read_input_tokens"],
            ["cacheWrite", "cache_creation_input_tokens"],
          ])
            if (Number.isSafeInteger(u?.[source]) && u[source] >= 0)
              counts[key] = String(u[source]);
          if (Object.keys(counts).length)
            await out.event("usage.observed", {
              observationId: "claude-turn",
              revision: 1,
              scope: "run",
              mode: "snapshot",
              counts,
            });
          return packet.subtype === "success" && !packet.is_error
            ? "succeeded"
            : packet.subtype === "error_max_turns"
              ? "interrupted"
              : "failed";
        }
      }
      throw Error("Claude ended without a result");
    },
  };
}

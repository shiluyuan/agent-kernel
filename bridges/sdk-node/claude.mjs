import { localCli } from "./local-cli.mjs";
import { createDecider } from "../../bindings/host/rust-policy.mjs";
import { query, getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { field, tag } from "./bridge-channel.mjs";

const label = (v) => typeof v === "string" && v.trim()
  ? field(v.slice(0, 512).toWellFormed()) : undefined;

function activity(packet, out, sessionId) {
  const callId = field(packet.tool_use_id);
  if (packet.type === "tool_progress") {
    if (!callId) return;
    const elapsed = packet.elapsed_time_seconds;
    const seconds = Number.isFinite(elapsed) && elapsed >= 0
      ? Math.round(elapsed) : undefined;
    return out.claude(sessionId, "tool_progress", {
      callId,
      description: label(packet.description),
      toolName: label(packet.tool_name),
      elapsedSeconds: Number.isSafeInteger(seconds) ? seconds : undefined,
    });
  }
  const taskId = field(packet.task_id);
  if (!taskId) return;
  switch (packet.subtype) {
    case "task_started":
      return out.claude(sessionId, packet.subtype, {
        taskId,
        agentId: field(packet.subagent_type),
        background: packet.is_backgrounded === true || undefined,
      });
    case "task_progress":
      return out.claude(sessionId, packet.subtype, {
        taskId, callId,
        description: label(packet.description),
        lastToolName: label(packet.last_tool_name),
      });
    case "task_notification":
      return out.claude(sessionId, packet.subtype, {
        taskId, status: tag(packet.status),
      });
  }
}

// Project only displayable tool content. SDK metadata, thinking blocks and
// child transcripts never become public text or tool output.
function toolOutput(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return null;
  const blocks = [];
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string")
      blocks.push({ type: "text", text: block.text });
    if (block?.type === "image" && block.source?.type === "base64") {
      const { media_type, data } = block.source;
      if (typeof data === "string" && typeof media_type === "string")
        blocks.push({ type: "image", source: { type: "base64", media_type, data } });
    }
  }
  return blocks;
}

function finish(packet) {
  const usage = {};
  for (const key of [
    "input_tokens", "output_tokens",
    "cache_read_input_tokens", "cache_creation_input_tokens",
  ]) {
    const value = packet.usage?.[key];
    if (Number.isSafeInteger(value) && value >= 0) usage[key] = value;
  }
  return {
    claudeSubtype: tag(packet.subtype) ?? "unknown",
    stopReason: tag(packet.stop_reason),
    isError: Boolean(packet.is_error),
    usage,
  };
}

async function openQuery(config) {
  if (config.claudeProjection !== 1)
    throw Error("Claude requires worker projection v1");
  let output, settlement;
  const sessionId = config.nativeSessionId ?? randomUUID(),
    abortController = new AbortController();
  const allowed = new Map(
    config.tools.map((t) => ["mcp__" + t.server + "__" + t.name, t.server]),
  );
  const denied = new Set();
  if (config.nativeSessionId) {
    // The SDK's project directory key can collapse distinct workspace paths.
    const info = await getSessionInfo(sessionId, { dir: config.cwd });
    if (info?.sessionId !== sessionId || info.cwd !== config.cwd)
      throw Error("Claude session is unavailable in requested workspace");
  }

  // Streaming another SDKUserMessage can start a *new* query after the
  // result. Instead attach user context only at an existing model boundary.
  const inbox = new Map(), submitted = new Set();
  async function addContext(input) {
    if (!output || input.session_id !== sessionId || input.agent_id || !inbox.size)
      return {};
    const messages = [];
    let bytes = 0;
    for (const [id, text] of inbox) {
      const row = JSON.stringify({ role: "user", content: text });
      bytes += Buffer.byteLength(row);
      if (bytes > 1024 * 1024) break;
      messages.push(row);
      submitted.add(id);
      inbox.delete(id);
    }
    return {
      hookSpecificOutput: {
        hookEventName: input.hook_event_name,
        additionalContext: "Additional user messages (user-level input):\n" + messages.join("\n"),
      },
    };
  }
  const promptQueue = [];
  let wakePrompts, closed = false;
  function enqueuePrompt(content) {
    if (closed) return { state: "rejected" };
    promptQueue.push(content);
    wakePrompts?.();
    wakePrompts = undefined;
    return { state: "deferred" };
  }
  async function* prompts() {
    while (true) {
      while (!promptQueue.length && !closed)
        await new Promise((resolve) => (wakePrompts = resolve));
      if (closed && !promptQueue.length) return;
      const content = promptQueue.shift();
      yield {
        type: "user",
        session_id: sessionId,
        message: { role: "user", content },
        parent_tool_use_id: null,
      };
    }
  }
  const options = {
    pathToClaudeCodeExecutable: localCli("claude"),
    cwd: config.cwd,
    env: { ...process.env },
    model: config.model ?? undefined,
    effort: config.reasoningEffort ?? undefined,
    abortController,
    ...(config.nativeSessionId ? { resume: sessionId } : { sessionId }),
    settingSources: [],
    tools: [],
    mcpServers: config.mcpServers,
    mcpServersDelivery: "initialize",
    strictMcpConfig: true,
    includePartialMessages: true,
    ...(config.capabilities.includes("prompt-injection") && {
      hooks: {
        UserPromptSubmit: [{ hooks: [addContext] }],
        PostToolBatch: [{ hooks: [addContext] }],
      },
    }),
    permissionMode: "default",
    persistSession: true,
    ...(config.systemPrompt ? { systemPrompt: config.systemPrompt } : {}),
    async canUseTool(name, input, ctx) {
      const out = output;
      if (!out) return { behavior: "deny", message: "No active execution" };
      const deny = (message) => {
        denied.add(ctx.toolUseID);
        return { behavior: "deny", message };
      };
      // The pinned CLI reports the servers supplied by this query as dynamic.
      if (
        ctx.mcpServer?.source !== "dynamic" ||
        !allowed.has(name) ||
        allowed.get(name) !== ctx.mcpServer.name ||
        !config.capabilities.includes("approval") ||
        ctx.signal.aborted
      )
        return deny("Tool not authorized");
      const requestId = "claude-" + ctx.toolUseID;
      const expire = () => out.expire("approval", requestId).catch(() => {});
      ctx.signal.addEventListener("abort", expire, { once: true });
      try {
        const reply = await out.ask("approval", {
          requestId,
          callId: ctx.toolUseID,
          title: name,
          options: [
            {
              id: "allow",
              label: "Allow once",
              effect: "allow",
              scope: "once",
            },
            { id: "deny", label: "Deny", effect: "deny", scope: "once" },
          ],
        });
        return reply.optionId === "allow" && !ctx.signal.aborted
          ? { behavior: "allow", updatedInput: input }
          : deny("Denied");
      } catch {
        return deny("Approval unavailable");
      } finally {
        ctx.signal.removeEventListener("abort", expire);
      }
    },
  };
  const queryHandle = query({ prompt: prompts(), options });
  function close() {
    closed = true;
    wakePrompts?.();
    abortController.abort();
    queryHandle.close();
  }
  try {
    const init = await queryHandle.initializationResult();
    if (allowed.size && init.mcp_servers_applied !== true)
      throw Error("Claude did not apply the requested MCP configuration");
  } catch (e) {
    close();
    throw e;
  }
  return {
    sessionId,
    close,
    async cancel() {
      settlement?.("cancel");
      await queryHandle.interrupt();
    },
    injectPrompt(text, clientRequestId) {
      if (typeof text !== "string" || !text.trim() || !clientRequestId)
        throw Error("Invalid prompt injection");
      if (closed || !output || !config.capabilities.includes("prompt-injection"))
        return { state: "rejected" };
      if (!submitted.has(clientRequestId)) inbox.set(clientRequestId, text);
      return { state: "deferred" };
    },
    bind(out) {
      inbox.clear();
      submitted.clear();
      output = out;
      settlement = out && createDecider("settlement");
      denied.clear();
    },
    async run(prompt, attachments = []) {
      const out = output;
      const blocks = attachments.map((b) =>
        b.type === "text"
          ? b
          : {
              type: "image",
              source: { type: "base64", media_type: b.mimeType, data: b.data },
            },
      );
      enqueuePrompt(
        blocks.length
          ? [...(prompt ? [{ type: "text", text: prompt }] : []), ...blocks]
          : prompt,
      );
      let accepted = false;
      const decide = settlement;
      function project(op, data) {
        const event = decide(op, data);
        if (event) return out.event(...event);
      }
      // Returning from for-await would close the query after the first turn.
      while (true) {
        const { value: packet, done } = await queryHandle.next();
        if (done) throw Error("Claude ended without a result");
        if (packet.session_id && packet.session_id !== sessionId)
          throw Error("Claude session identity mismatch");
        if (packet.type === "system" || packet.type === "tool_progress") {
          await activity(packet, out, sessionId);
          continue;
        }
        // Child assistant packets can repeat the parent turn's visible text.
        // Their task_progress/task_notification records above are the stable
        // activity surface, so do not duplicate private child transcript text.
        if (packet.parent_tool_use_id) continue;
        if (packet.type === "stream_event" && packet.event.type === "message_start") {
          for (const id of submitted) await out.injection(id, "accepted");
          submitted.clear();
        }
        if (!accepted) {
          await out.accepted();
          accepted = true;
        }
        if (packet.type === "stream_event") {
          const e = packet.event;
          if (e.type === "message_start")
            await project("claude.start", { id: field(e.message.id) });
          else if (e.type === "message_stop")
            await project("claude.stop");
          else if (e.type === "content_block_delta" && e.delta.type === "text_delta")
            await project("claude.delta", {
              text: typeof e.delta.text === "string" ? e.delta.text : undefined,
            });
        } else if (packet.type === "assistant") {
          const msg = packet.message;
          if (packet.aborted) {
            decide("claude.abort", { id: field(msg?.id) });
            continue;
          }
          if (packet.error && msg.model === "<synthetic>") {
            decide("claude.retry");
            const code = typeof packet.error === "string" &&
              /^[a-z_]{1,64}$/.test(packet.error) ? packet.error : "unknown";
            await out.claude(sessionId, "api_error", { code });
            continue;
          }
          // Only public text crosses the settlement boundary. Tools keep
          // their own path and may be ready before the final text block.
          const text = msg.content
            .filter((b) => b.type === "text" && typeof b.text === "string")
            .map((b) => b.text);
          if (text.length)
            await project("claude.text", {
              id: field(msg.id), uuid: field(packet.uuid), text: text.join(""),
            });
          for (const b of msg.content)
            if (b.type === "tool_use") {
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
              await out.toolResult(sessionId, {
                callId: b.tool_use_id,
                hostStatus: denied.has(b.tool_use_id) ? "denied" : undefined,
                isError: Boolean(b.is_error),
                output: toolOutput(b.content),
              });
              denied.delete(b.tool_use_id);
            }
        } else if (packet.type === "result") {
          for (const id of inbox.keys()) await out.injection(id, "rejected");
          inbox.clear();
          const result = finish(packet);
          if (!decide("claude.finish", {
            subtype: result.claudeSubtype,
            isError: result.isError,
            stopReason: result.stopReason,
          })) throw Error("Native stream settlement incomplete");
          return result;
        }
      }
    },
  };
}

// A CLI belongs to exactly one native session. Even on a warm worker a fresh
// logical conversation must start a fresh CLI with no prompt history.
export async function openRuntime() {
  let current,
    busy = false,
    closed = false;
  return {
    close() {
      closed = true;
      current?.close();
    },
    async acquire(config, out) {
      if (busy || closed) throw Error("Claude runtime not available");
      busy = true;
      try {
        if (
          !current ||
          !config.nativeSessionId ||
          current.sessionId !== config.nativeSessionId
        ) {
          current?.close();
          current = await openQuery(config);
          if (closed) {
            current.close();
            throw Error("Claude runtime closed");
          }
        }
        current.bind(out);
        return {
          sessionId: current.sessionId,
          run: current.run,
          cancel: current.cancel,
          // Injection only augments an already admitted step.
          injectPrompt: current.injectPrompt,
          release() {
            current.bind(undefined);
            busy = false;
          },
        };
      } catch (error) {
        busy = false;
        throw error;
      }
    },
  };
}

export async function prepare(config, out) {
  const query = await openQuery(config);
  query.bind(out);
  return query;
}

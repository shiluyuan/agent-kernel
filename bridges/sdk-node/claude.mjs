import { query, getSessionInfo } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";

const bounded = (value, limit = 512) =>
  typeof value === "string" && value.trim() ? value.slice(0, limit) : undefined;
const taskStatus = (status) =>
  status === "completed"
    ? "succeeded"
    : status === "failed"
      ? "failed"
      : status === "stopped"
        ? "interrupted"
        : "unknown";

// Only the final SDK result carries the turn's stop reason. A partial
// assistant block or a transient provider error may be followed by a retry.
export async function reportClaudeResult(packet, out) {
  const stop = packet.stop_reason;
  let reason;
  if (packet.subtype === "error_max_budget_usd") reason = "budget";
  else if (packet.subtype === "error_max_turns") reason = "turns";
  else if (stop === "length" || stop === "max_tokens") reason = "length";
  else if (stop === "model_context_window_exceeded") reason = "context";
  if (reason) {
    await out.event("diagnostic", {
      code: "answer.incomplete." + reason,
      severity: "warning",
      message: "The answer stopped at an execution limit.",
    });
    return "interrupted";
  }
  return packet.subtype === "success" && !packet.is_error
    ? "succeeded"
    : "failed";
}

async function openQuery(config) {
  const providerEnv = { ...process.env };
  const keySource = config.modelGateway?.apiKeyEnv ?? process.env.AGENT_KERNEL_MODEL_API_KEY_ENV;
  if (keySource && !providerEnv.ANTHROPIC_API_KEY && !providerEnv.ANTHROPIC_AUTH_TOKEN && providerEnv[keySource])
    providerEnv.ANTHROPIC_API_KEY = providerEnv[keySource];
  let output;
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
    cwd: config.cwd,
    env: providerEnv,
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
      let accepted = false,
        stream;
      const names = new Map();
      const complete = (messageId, text) =>
        out.event("message.completed", { messageId, role: "assistant", text });
      // Returning from for-await would close the query after the first turn.
      while (true) {
        const { value: packet, done } = await queryHandle.next();
        if (done) throw Error("Claude ended without a result");
        if (packet.session_id && packet.session_id !== sessionId)
          throw Error("Claude session identity mismatch");
        if (packet.type === "system") {
          // Claude's task notifications are the provider's public lifecycle
          // stream. Keep the stable task identity, phase and bounded summary,
          // while deliberately omitting prompts, output files and raw SDK data.
          if (packet.subtype === "task_started") {
            void out.event("delegation.observed", {
              nativeChildId: packet.task_id,
              phase: "started",
              status: "running",
              ...(bounded(packet.subagent_type) && {
                agentId: bounded(packet.subagent_type),
              }),
              ...(packet.is_backgrounded === true && { background: true }),
            });
          } else if (packet.subtype === "task_progress") {
            const callId = packet.tool_use_id ?? packet.task_id;
            const message = bounded(packet.description) ?? bounded(packet.last_tool_name);
            if (callId && message)
              void out.event("tool.progress", { callId, message });
            void out.event("delegation.observed", {
              nativeChildId: packet.task_id,
              phase: "updated",
              status: "running",
            });
          } else if (packet.subtype === "task_notification") {
            void out.event("delegation.observed", {
              nativeChildId: packet.task_id,
              phase: "ended",
              status: taskStatus(packet.status),
            });
          }
          continue;
        }
        if (packet.type === "tool_progress") {
          const callId = packet.tool_use_id;
          if (callId) {
            const seconds = Number(packet.elapsed_time_seconds);
            const label = bounded(packet.description) ?? bounded(packet.tool_name) ?? "工具执行中";
            const message = Number.isFinite(seconds) && seconds >= 0
              ? `${label} · ${Math.round(seconds)}s`
              : label;
            void out.event("tool.progress", { callId, message });
          }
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
          if (e.type === "message_start") {
            stream = { id: e.message.id, text: [] };
          } else if (e.type === "message_stop") {
            if (stream?.text.length)
              await complete(stream.id, stream.text.join(""));
            stream = undefined;
          } else if (
            stream &&
            e.type === "content_block_delta" &&
            e.delta.type === "text_delta"
          )
            await out.event("message.delta", {
              messageId: stream.id,
              role: "assistant",
              text: e.delta.text,
            });
        } else if (packet.type === "assistant") {
          const msg = packet.message;
          if (packet.aborted) {
            stream = undefined;
            continue;
          }
          if (packet.error && msg.model === "<synthetic>") {
            stream = undefined;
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
          // In partial mode each finished block has its own assistant packet.
          // Keep the text until message_stop, but publish tool inputs promptly.
          const text = msg.content
            .filter((b) => b.type === "text")
            .map((b) => b.text);
          if (text.length) {
            if (stream?.id === msg.id) stream.text.push(...text);
            else await complete(msg.id, text.join(""));
          }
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
                status: denied.has(b.tool_use_id)
                  ? "denied"
                  : b.is_error
                    ? "failed"
                    : "succeeded",
                output: b.content,
              });
              names.delete(b.tool_use_id);
              denied.delete(b.tool_use_id);
            }
        } else if (packet.type === "result") {
          for (const id of inbox.keys()) await out.injection(id, "rejected");
          inbox.clear();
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
          return reportClaudeResult(packet, out);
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

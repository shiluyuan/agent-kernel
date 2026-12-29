import { localCli } from "./local-cli.mjs";
import { createMessages } from "./dsh-messages.mjs";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { fileURLToPath } from "node:url";
import { field, tag } from "./bridge-channel.mjs";
import { resolve } from "node:path";
const patch = (name) => fileURLToPath(new URL(name, import.meta.url));
const visible = (blocks) =>
  (blocks ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("");
const bounded = (value, limit = 65536) =>
  typeof value === "string" ? value.slice(0, limit).toWellFormed() : value;
// Keep SDK-specific aliases here. Only bounded scalar fields cross the
// private bridge. Never serialize the original notification or reason object.
const identifier = (v) => Number.isSafeInteger(v) && v >= 0 ? String(v) : field(v);

export async function openRuntime(config, pooled = false, retire) {
  // An older worker cannot interpret private DSH notices. Refuse before
  // starting the harness, including when no notifications would be emitted.
  if (config.dshProjection !== 1 || config.toolProjection !== 1)
    throw Error("DSH requires worker projection v1 and SDK tool results");
  if (pooled && process.env.AGENT_KERNEL_DSH_STEER_PORT)
    throw Error("Steering requires an ephemeral execution");
  const patches = [patch("./dsh-policy.yml")];
  const responses = Boolean(process.env.DSH_OPENAI_BASE_URL);
  if (responses) {
    if (
      process.env.DSH_BASE_URL ||
      !config.model ||
      !process.env.DSH_OPENAI_API_KEY
    )
      throw Error(
        "DSH Responses requires a single gateway, API key and explicit model",
      );
    patches.push(patch("./dsh-responses.yml"));
  } else if (process.env.DSH_BASE_URL) {
    patches.push(patch("./dsh-endpoint.yml"));
  }
  const sessions = new Map(),
    active = new Map();
  const interaction = config.capabilities.includes("interaction");
  if (interaction) patches.push(patch("./dsh-questions.yml"));
  async function onUserQuestion(r, { signal }) {
    const out = active.get(r.sessionId);
    if (!out || signal.aborted) return { cancelled: true };
    const questions = r.questions.map((q) => ({
      id: q.id,
      prompt: q.question,
      required: true,
      kind: q.options?.length
        ? q.multiSelect
          ? "multiple"
          : "single"
        : "text",
      ...(q.options?.length
        ? { options: q.options.map((o) => ({ id: o.label, label: o.label })) }
        : {}),
    }));
    const expired = () => out.expire("interaction", r.requestId);
    signal.addEventListener("abort", expired, { once: true });
    try {
      const result = await out.ask("interaction", {
        requestId: r.requestId,
        title: "Input requested",
        questions,
      });
      return {
        answers: questions.map((q) => {
          const answer = result.answers[q.id];
          return {
            id: q.id,
            selected:
              q.kind === "text"
                ? []
                : Array.isArray(answer)
                  ? answer
                  : [answer],
            ...(q.kind === "text" ? { custom: answer } : {}),
          };
        }),
      };
    } catch {
      return { cancelled: true };
    } finally {
      signal.removeEventListener("abort", expired);
    }
  }
  const hosted =
    pooled ||
    config.capabilities.includes("stream") ||
    config.capabilities.includes("prompt-injection") ||
    config.callbackTools?.length ||
    config.tools.length;
  let bridge;
  if (hosted) {
    const { openHost } = await import("./dsh-host.mjs");
    bridge = await openHost(config, undefined, pooled);
    patches.push(patch("./dsh-host.yml"));
  }
  if (config.systemPrompt) patches.push(patch("./dsh-prompt.yml"));
  const effortMap = Object.fromEntries(
    (config.modelGateway?.reasoningEfforts ?? []).map((effort) => [
      effort,
      effort,
    ]),
  );
  const harness = new DeepSeekHarness({
    dshBin: localCli("dsh"),
    ...(interaction ? { onUserQuestion } : {}),
    cwd: config.cwd,
    processCwd: config.cwd,
    dshHome: process.env.DSH_HOME,
    profile: "sdk-minimal",
    patches,
    // `provider` here is the DSH SDK adapter, not the model gateway name.
    // LiteLLM remains an external OpenAI Responses gateway selected by the
    // Kernel route. Keep the adapter stable so a gateway label such as
    // `litellm` is never mistaken for a DSH-native provider.
    ...(responses ? { provider: "kernel-gateway" } : {}),
    model: config.model ?? undefined,
    reasoningEffort: config.reasoningEffort ?? undefined,
    env: {
      ...process.env,
      ...bridge?.env,
      AGENT_KERNEL_DSH_IMAGE: config.capabilities.includes("image-input")
        ? "1"
        : "0",
      ...(responses ? { AGENT_KERNEL_DSH_MODEL: config.model } : {}),
      ...(responses
        ? {
            AGENT_KERNEL_DSH_REASONING_EFFORTS_JSON: Object.keys(effortMap)
              .length
              ? JSON.stringify(effortMap)
              : "false",
          }
        : {}),
      ...(config.systemPrompt
        ? { AGENT_KERNEL_DSH_PROMPT: config.systemPrompt }
        : {}),
    },
  });
  let handoff;
  try {
    await harness.start();
    if (process.env.DSH_HOME && (pooled || config.nativeSessionId)) {
      const { createHandoff } = await import("./dsh-handoff.mjs");
      handoff = await createHandoff(process.env.DSH_HOME, retire);
    }
  } catch (error) {
    await bridge?.close();
    await harness.close();
    throw error;
  }
  return {
    async close() {
      try {
        await bridge?.close();
      } finally {
        await harness.close();
        await handoff?.close();
      }
    },
    async acquire(request, out, signal) {
      const id = request.nativeSessionId;
      if (id && !sessions.has(id)) await handoff?.acquire(id, signal);
      const session = id
        ? (sessions.get(id) ?? (await harness.resumeSession(id)))
        : harness.session();
      if (!id) await handoff?.acquire(session.id, signal);
      if (active.has(session.id)) throw Error("DSH session is busy");
      active.set(session.id, out);
      try {
        const cwd = await session.getWorkingDirectory();
        if (resolve(cwd) !== resolve(config.cwd))
          throw Error("DSH workspace mismatch");
        const host = await bridge?.bind(session.id, out);
        const messages = host ?? createMessages(out, false);
        sessions.set(session.id, session);
        return {
          sessionId: session.id,
          cancel: messages.cancel,
          ...(host
            ? {
                injectPrompt(text, clientRequestId) {
                  return host.inject({ clientRequestId, text });
                },
              }
            : {}),
          async release() {
            await host?.release();
            active.delete(session.id);
          },
          run: (input, attachments) =>
            runTurn(session, messages, out, input, attachments),
        };
      } catch (error) {
        active.delete(session.id);
        throw error;
      }
    },
  };
}

export async function prepare(config, out) {
  const runtime = await openRuntime(config);
  try {
    const driver = await runtime.acquire(config, out);
    return { ...driver, close: runtime.close };
  } catch (error) {
    await runtime.close();
    throw error;
  }
}

async function runTurn(session, messages, out, input, attachments = []) {
  // The high-level SDK routes leading slashes to native commands even inside text blocks.
  const firstText =
    input || attachments.find((block) => block.type === "text")?.text || "";
  if (firstText.trimStart().startsWith("/"))
    throw Error("Native commands are unavailable");
  let accepted = false;
  const content = attachments.length
    ? [...(input ? [{ type: "text", text: input }] : []), ...attachments]
    : input;
  const result = await session.run(content, {
    onNotification({ method, params }) {
      if (!params) return;
      if (method === "session.status" && params.sessionId === session.id) {
        out.dsh(session.id, method, { status: tag(params.status || params.state) });
        return;
      }
      if (method === "subagent.started" || method === "subagent.finished") {
        if ((params.parentSessionId ?? params.sessionId) !== session.id) return;
        const childId = field(params.childSessionId ?? params.childId ?? params.agentId ?? params.id);
        if (childId) out.dsh(session.id, method, { childId, status: tag(params.status) });
        return;
      }
      if (method !== "session.event" || params.sessionId !== session.id) return;
      const { type, data, seq } = params.event;
      if (["turn/start", "turn/end", "step/start", "step/end"].includes(type) && data) {
        const turn = data.turnId ?? data.turn;
        if (turn == null || identifier(turn)) {
          out.dsh(session.id, type, {
            turn: identifier(turn),
            step: identifier(data.stepId ?? data.step),
            title: [data.title, data.name, data.label].find((v) => field(v)),
            status: tag(data.status),
            reason: tag(data.reason?.kind ?? data.reason),
            outcome: tag(data.outcome),
          });
        }
      }
      if (!accepted && (type === "user/message" || type === "turn/start")) {
        accepted = true;
        out.accepted();
      }
      if (type === "assistant/message") {
        const text = visible((data.message && data.message.content) || data.content);
        messages.completed(seq, text);
      } else if (type === "tool/call") {
        let value;
        try {
          value = typeof data.arguments === "string" ? JSON.parse(data.arguments) : data.arguments;
        } catch {
          out.event("diagnostic", { code: "dsh.tool_arguments_invalid", severity: "warning", message: "DSH tool arguments could not be decoded." });
          return;
        }
        out.event("tool.input.ready", {
          callId: data.callId,
          name: data.name,
          input: value,
        });
      } else if (type === "tool/result") {
        const msg = data.message || data;
        const callId = msg.toolCallId || data.callId;
        if (typeof callId !== "string" || !callId) {
          out.event("diagnostic", { code: "dsh.tool_result_missing_call", severity: "warning", message: "DSH tool result had no call id." });
          return;
        }
        out.toolResult(session.id, {
          callId,
          name: field(data.name),
          hostStatus: messages.toolStatus?.(callId),
          isError: Boolean(msg.isError || data.error),
          output: bounded(visible(msg.content || data.content)) ||
            (data.error ? "Tool failed" : ""),
        });
      }
    },
  });
  if (result.sessionId !== session.id) throw Error("DSH session changed");
  if (!accepted && result.events.length) {
    out.accepted();
  }
  if (result.finishReason === "completed") messages.verify();
  return { dshFinishReason: tag(result.finishReason) ?? "unknown" };
}

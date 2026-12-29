import { localCli } from "./local-cli.mjs";
import { createMessages } from "./dsh-messages.mjs";
import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { fileURLToPath } from "node:url";
import { ask, field, promptContent, tag, visibleText } from "./bridge-channel.mjs";
import { decide } from "../../bindings/host/rust-policy.mjs";
import { resolve } from "node:path";
const patch = (name) => fileURLToPath(new URL(`./dsh-${name}.yml`, import.meta.url));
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
  const { capabilities, model, systemPrompt } = config;
  const interaction = capabilities.includes("interaction");
  const responses = Boolean(process.env.DSH_OPENAI_BASE_URL);
  const sdk = decide("routing", "sdk.dsh", {
    pooled, responses, interaction,
    steering: Boolean(process.env.AGENT_KERNEL_DSH_STEER_PORT),
    endpoint: Boolean(process.env.DSH_BASE_URL),
    key: Boolean(process.env.DSH_OPENAI_API_KEY),
    model: Boolean(model),
    efforts: config.modelGateway?.reasoningEfforts ?? [],
    stream: capabilities.includes("stream"),
    injection: capabilities.includes("prompt-injection"),
    tools: Boolean(config.callbackTools?.length || config.tools.length),
    prompt: Boolean(systemPrompt),
    image: capabilities.includes("image-input"),
  });
  if (sdk.error) throw Error(sdk.error);
  const sessions = new Map(), active = new Map();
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
    try {
      const result = await ask(out, "interaction", signal, {
        requestId: r.requestId,
        title: "Input requested",
        questions,
      });
      return {
        answers: questions.map((q) => {
          const answer = result.answers[q.id];
          return q.kind === "text"
            ? { id: q.id, selected: [], custom: answer }
            : { id: q.id, selected: Array.isArray(answer) ? answer : [answer] };
        }),
      };
    } catch {
      return { cancelled: true };
    }
  }
  let bridge;
  if (sdk.hosted) {
    const { openHost } = await import("./dsh-host.mjs");
    bridge = await openHost(config, undefined, pooled);
  }
  const harness = new DeepSeekHarness({
    dshBin: localCli("dsh"),
    ...(interaction ? { onUserQuestion } : {}),
    cwd: config.cwd,
    processCwd: config.cwd,
    dshHome: process.env.DSH_HOME,
    ...sdk.options,
    patches: sdk.patches.map(patch),
    model: model ?? undefined,
    reasoningEffort: config.reasoningEffort ?? undefined,
    env: {
      ...process.env,
      ...bridge?.env,
      ...sdk.env,
      ...(responses && { AGENT_KERNEL_DSH_MODEL: model }),
      ...(systemPrompt && { AGENT_KERNEL_DSH_PROMPT: systemPrompt }),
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
            runTurn(session, messages, out, sdk.activity, input, attachments),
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

async function runTurn(session, messages, out, activity, input, attachments = []) {
  // The high-level SDK routes leading slashes to native commands even inside text blocks.
  const firstText =
    input || attachments.find((block) => block.type === "text")?.text || "";
  if (firstText.trimStart().startsWith("/"))
    throw Error("Native commands are unavailable");
  let accepted = false;
  const content = promptContent(input, attachments);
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
      if (activity.includes(type) && data) {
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
        const text = visibleText(data.message?.content || data.content) ?? "";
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
          output: bounded(visibleText(msg.content || data.content)) ||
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

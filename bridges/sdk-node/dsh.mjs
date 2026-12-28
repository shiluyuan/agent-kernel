import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { fileURLToPath } from "node:url";
import { createHandoff } from "./dsh-handoff.mjs";
import { openHost } from "./dsh-host.mjs";
import { resolve } from "node:path";
const patch = (name) => fileURLToPath(new URL(name, import.meta.url));
const visible = (blocks) =>
  (blocks ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
const bounded = (value, limit = 65536) =>
  typeof value === "string" ? value.slice(0, limit) : value;
// Native turn reasons are tagged objects. A step end normally omits a
// reason, but a provider limit, error or cancellation must never look green.
function endStatus(data) {
  const reason = data.status ?? data.reason?.kind ?? data.reason ?? data.outcome;
  switch (reason) {
    case undefined:
    case "completed":
    case "success":
    case "succeeded":
      return "succeeded";
    case "cancelled":
    case "canceled":
    case "aborted":
      return "cancelled";
    case "blocked":
    case "failed":
    case "error":
      return "failed";
    default:
      // Includes max-tokens, length, timeout, forked and interrupted.
      return "interrupted";
  }
}

export async function openRuntime(config, pooled = false, retire) {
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
  const bridge = hosted ? await openHost(config, undefined, pooled) : undefined;
  if (bridge) patches.push(patch("./dsh-host.yml"));
  if (config.systemPrompt) patches.push(patch("./dsh-prompt.yml"));
  const effortMap = Object.fromEntries(
    (config.modelGateway?.reasoningEfforts ?? []).map((effort) => [
      effort,
      effort,
    ]),
  );
  const harness = new DeepSeekHarness({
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
    env: (() => {
      const env = { ...process.env };
      const source =
        config.modelGateway?.apiKeyEnv ??
        process.env.AGENT_KERNEL_MODEL_API_KEY_ENV;
      if (source && !env.DSH_OPENAI_API_KEY && env[source])
        env.DSH_OPENAI_API_KEY = env[source];
      return {
        ...env,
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
      };
    })(),
  });
  let handoff;
  try {
    await harness.start();
    if (process.env.DSH_HOME && (pooled || config.nativeSessionId))
      handoff = await createHandoff(process.env.DSH_HOME, retire);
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
        sessions.set(session.id, session);
        return {
          sessionId: session.id,
          cancel: () => host?.cancel(),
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
            runTurn(session, host, out, input, attachments),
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

export function createDshActivityProjector(out) {
  const activities = new Map();
  function observe(type, data = {}) {
    if (!["turn/start", "step/start", "step/end", "turn/end"].includes(type)) return;
    const kind = type.startsWith("turn") ? "plan" : "step";
    const field = kind === "plan" ? "turn" : "step";
    const rawId = data[field + "Id"] ?? data[field];
    if (rawId == null || rawId === "") return;
    const turn = data.turnId ?? data.turn;
    const id = kind === "step" && turn != null ? turn + ":" + rawId : rawId;
    const activityId = "dsh-" + kind + "-" + id;
    if (activityId.length > 512) return;
    if (type.endsWith("/start")) {
      if (activities.has(activityId)) return;
      const title = [data.title, data.name, data.label].find(
        (value) => typeof value === "string" && value.trim(),
      ) ?? kind + " " + id;
      const steps = kind === "step" ? [{ id: activityId, label: title, status: "running" }] : undefined;
      out.event("activity.snapshot", { activityId, revision: 1, kind, title, status: "running", ...(steps ? { steps } : {}) });
      activities.set(activityId, { title, ended: false });
      return;
    }
    const previous = activities.get(activityId);
    if (!previous || previous.ended) return;
    const status = endStatus(data);
    const changes = { status };
    if (kind === "step") {
      // The step vocabulary has no interrupted status. The enclosing
      // activity preserves that distinction for replay and diagnostics.
      changes.steps = [{
        id: activityId,
        label: previous.title,
        status: status === "interrupted" ? "cancelled" : status,
      }];
    }
    out.event("activity.delta", { activityId, baseRevision: 1, revision: 2, changes });
    previous.ended = true;
  }
  return { observe };
}

async function runTurn(session, host, out, input, attachments = []) {
  // The high-level SDK routes leading slashes to native commands even inside text blocks.
  const firstText =
    input || attachments.find((block) => block.type === "text")?.text || "";
  if (firstText.trimStart().startsWith("/"))
    throw Error("Native commands are unavailable");
  let accepted = false;
  const tools = new Map();
  const projectActivity = createDshActivityProjector(out);
  const content = attachments.length
    ? [...(input ? [{ type: "text", text: input }] : []), ...attachments]
    : input;
  const result = await session.run(content, {
    onNotification({ method, params }) {
      if (!params) return;
      if (method === "session.status" && params.sessionId === session.id) {
        const observed = params.status || params.state;
        const state = ["running", "idle", "requires_action"].includes(observed) ? observed : "unknown";
        out.event("session.state_observed", { nativeSessionId: session.id, state });
        return;
      }
      if (method === "subagent.started" || method === "subagent.finished") {
        if ((params.parentSessionId ?? params.sessionId) !== session.id) return;
        const nativeChildId = params.childSessionId ?? params.childId ?? params.agentId ?? params.id;
        if (typeof nativeChildId === "string" && nativeChildId.trim() && nativeChildId.length <= 512) {
          const phase = method === "subagent.started" ? "started" : "ended";
          const observed = params.status === "ok" ? "succeeded"
            : params.status === "error" ? "failed" : params.status ?? "closed";
          const status = phase === "started" ? "running" :
            ["pending", "running", "succeeded", "failed", "interrupted", "closed", "unknown"].includes(observed) ? observed : "unknown";
          out.event("delegation.observed", { nativeChildId, phase, status });
        }
        return;
      }
      if (method !== "session.event" || params.sessionId !== session.id) return;
      const { type, data, seq } = params.event;
      projectActivity.observe(type, data);
      if (!accepted && (type === "user/message" || type === "turn/start")) {
        accepted = true;
        out.accepted();
      }
      if (type === "assistant/message") {
        const text = visible((data.message && data.message.content) || data.content);
        if (host) host.completed(seq, text);
        else if (text)
          out.event("message.completed", {
            messageId: "dsh-" + seq,
            role: "assistant",
            text,
          });
      } else if (type === "tool/call") {
        tools.set(data.callId, data.name);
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
        if (!host || host.completeTool(callId)) out.event("tool.completed", {
          callId,
          name: tools.get(callId) ?? data.name ?? "tool",
          status:
            host?.toolStatus(callId, Boolean(msg.isError || data.error)) ??
            (msg.isError || data.error ? "failed" : "succeeded"),
          output: bounded(visible(msg.content || data.content)) || (typeof data.error === "string" ? data.error.slice(0, 512) : ""),
        });
      }
    },
  });
  if (result.sessionId !== session.id) throw Error("DSH session changed");
  if (!accepted && result.events.length) {
    out.accepted();
  }
  if (result.finishReason === "completed") {
    host?.verify();
    return "succeeded";
  }
  if (result.finishReason === "aborted") return "cancelled";
  if (
    result.finishReason === "max_tokens" ||
    result.finishReason === "length"
  ) {
    await out.event("diagnostic", {
      code: "answer.incomplete.length",
      severity: "warning",
      message: "The answer stopped at an execution limit.",
    });
    return "interrupted";
  }
  return "failed";
}

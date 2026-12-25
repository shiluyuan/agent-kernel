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
const endStatus = (reason) =>
  reason === "completed" || reason === "success"
    ? "succeeded"
    : reason === "aborted" || reason === "cancelled"
      ? "interrupted"
      : reason === "failed" || reason === "error"
        ? "failed"
        : "unknown";
// Activity snapshots use the kernel's closed status vocabulary. DSH emits
// several lifecycle labels that are useful to the SDK but are not protocol
// statuses, such as `ended`, `idle`, and provider-specific values. Keep those
// labels at the bridge boundary instead of leaking invalid events downstream.
const activityStatus = (reason) =>
  reason === "running"
    ? "running"
    : reason === "completed" ||
        reason === "success"
      ? "succeeded"
      : reason === "aborted" ||
          reason === "cancelled" ||
          reason === "canceled"
        ? "interrupted"
        : reason === "failed" || reason === "error"
          ? "failed"
          : undefined;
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
          cancel: () => host.cancel(),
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
    const rawId = String(data[field] ?? data[field + "Id"] ?? "unknown");
    const id = kind === "step" && !data.stepId ? String(data.turn ?? "unknown") + ":" + rawId : rawId;
    const activityId = "dsh-" + kind + "-" + id;
    if (type.endsWith("/start")) {
      const title = data.title || data.name || data.label || kind + " " + id;
      const steps = kind === "step" ? [{ id: activityId, label: title, status: "running" }] : undefined;
      out.event("activity.snapshot", { activityId, revision: 1, kind, title, status: "running", ...(steps ? { steps } : {}) });
      activities.set(activityId, { revision: 1, title });
      return;
    }
    const previous = activities.get(activityId);
    if (!previous) return;
    const raw = String(data.status || data.reason || data.outcome || "succeeded").toLowerCase();
    const status = raw === "failed" || raw === "error" ? "failed" : raw === "cancelled" || raw === "canceled" || raw === "aborted" ? "cancelled" : raw === "interrupted" || raw === "timeout" || raw === "length" ? "interrupted" : "succeeded";
    const revision = previous.revision + 1;
    const changes = { status };
    if (kind === "step") changes.steps = [{ id: activityId, label: previous.title, status }];
    out.event("activity.delta", { activityId, baseRevision: previous.revision, revision, changes });
    previous.revision = revision;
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
      if ((method === "subagent.started" || method === "subagent.finished") && params.sessionId === session.id) {
        const nativeChildId = params.childId || params.agentId || params.id || params.subagentId || params.childSessionId;
        if (typeof nativeChildId === "string" && nativeChildId) {
          const phase = method === "subagent.started" ? "started" : "ended";
          const observed = String(params.status || "closed").toLowerCase();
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

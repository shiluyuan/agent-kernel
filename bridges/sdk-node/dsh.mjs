import { DeepSeekHarness } from "@deepseek-ai/dsh-sdk-client";
import { fileURLToPath } from "node:url";
import { openHost } from "./dsh-host.mjs";
import { resolve } from "node:path";
const patch = (name) => fileURLToPath(new URL(name, import.meta.url));
const visible = (blocks) =>
  (blocks ?? [])
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
export async function prepare(config, out) {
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
  let session;
  const interaction = config.capabilities.includes("interaction");
  if (interaction) patches.push(patch("./dsh-questions.yml"));
  async function onUserQuestion(r, { signal }) {
    if (!session || r.sessionId !== session.id || signal.aborted)
      return { cancelled: true };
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
    config.capabilities.includes("stream") ||
    config.callbackTools?.length ||
    config.tools.length;
  const host = hosted ? await openHost(config, out) : undefined;
  if (host) patches.push(patch("./dsh-host.yml"));
  if (config.systemPrompt) patches.push(patch("./dsh-prompt.yml"));
  const harness = new DeepSeekHarness({
    ...(interaction ? { onUserQuestion } : {}),
    cwd: config.cwd,
    processCwd: config.cwd,
    dshHome: process.env.DSH_HOME,
    profile: "sdk-minimal",
    patches,
    ...(responses ? { provider: "kernel-gateway" } : {}),
    model: config.model ?? undefined,
    env: {
      ...process.env,
      ...host?.env,
      AGENT_KERNEL_DSH_IMAGE: config.capabilities.includes("image-input")
        ? "1"
        : "0",
      ...(responses ? { AGENT_KERNEL_DSH_MODEL: config.model } : {}),
      ...(config.systemPrompt
        ? { AGENT_KERNEL_DSH_PROMPT: config.systemPrompt }
        : {}),
    },
  });
  try {
    await harness.start();
    session = config.nativeSessionId
      ? await harness.resumeSession(config.nativeSessionId)
      : harness.session();
    const cwd = await session.getWorkingDirectory();
    if (resolve(cwd) !== resolve(config.cwd))
      throw Error("DSH workspace mismatch");
    host?.bind(session.id);
    return {
      sessionId: session.id,
      async close() {
        await host?.close();
        await harness.close();
      },
      async run(input, attachments = []) {
        // The high-level SDK routes leading slashes to native commands even inside text blocks.
        const firstText =
          input ||
          attachments.find((block) => block.type === "text")?.text ||
          "";
        if (firstText.trimStart().startsWith("/"))
          throw Error("Native commands are unavailable");
        let accepted = false;
        const tools = new Map();
        const content = attachments.length
          ? [...(input ? [{ type: "text", text: input }] : []), ...attachments]
          : input;
        const result = await session.run(content, {
          onNotification({ method, params }) {
            if (method !== "session.event" || params.sessionId !== session.id)
              return;
            const { type, data, seq } = params.event;
            if (
              !accepted &&
              (type === "user/message" || type === "turn/start")
            ) {
              accepted = true;
              out.accepted();
            }
            if (type === "assistant/message") {
              const text = visible(data.message.content);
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
                value = JSON.parse(data.arguments);
              } catch {
                return;
              }
              out.event("tool.input.ready", {
                callId: data.callId,
                name: data.name,
                input: value,
              });
            } else if (type === "tool/result") {
              const msg = data.message;
              out.event("tool.completed", {
                callId: msg.toolCallId,
                name: tools.get(msg.toolCallId) ?? "tool",
                status:
                  host?.toolStatus(msg.toolCallId, msg.isError) ??
                  (msg.isError ? "failed" : "succeeded"),
                output: visible(msg.content),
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
      },
    };
  } catch (e) {
    await host?.close();
    await harness.close();
    throw e;
  }
}

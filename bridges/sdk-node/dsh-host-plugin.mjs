// Loaded by the native Harness inside the execution's child process.
export const name = "agent-kernel-host";
export const inject = ["agents", "tools"];
export async function apply(ctx) {
  const port = Number(process.env.AGENT_KERNEL_DSH_PORT);
  const token = process.env.AGENT_KERNEL_DSH_TOKEN;
  if (!Number.isInteger(port) || !token) throw Error("Missing host bridge");
  async function post(path, body, signal) {
    const res = await fetch("http://127.0.0.1:" + port + "/" + path, {
      method: "POST",
      headers: {
        authorization: "Bearer " + token,
        "content-type": "application/json",
      },
      redirect: "error",
      body: JSON.stringify(body),
      signal,
    });
    if (!res.ok) throw Error("Kernel host request failed");
    return res.json();
  }
  const { tools, stream } = await post("catalog", {});
  if (stream) {
    // Coalesce only adjacent chunks from the same attempt. End markers retain wire order.
    let queue = [],
      draining,
      failed;
    async function drain() {
      while (queue.length)
        await post("frames", { frames: queue.splice(0, 64) });
    }
    function flush() {
      if (draining || failed || !queue.length) return;
      draining = drain()
        .catch(() => {
          failed = true;
          queue = [];
        })
        .finally(() => {
          draining = undefined;
          flush();
        });
    }
    ctx.on("agent/assistant-stream", ({ agent, frame }) => {
      if (failed) return;
      const { attemptId } = frame;
      const sessionId = agent.session.id;
      if (frame.type === "chunk" && frame.chunk.type === "text-delta") {
        const last = queue.at(-1);
        if (
          last?.text !== undefined &&
          last.attemptId === attemptId &&
          last.sessionId === sessionId &&
          last.text.length < 8192
        ) {
          last.text += frame.chunk.text;
        } else queue.push({ sessionId, attemptId, text: frame.chunk.text });
      } else if (frame.type === "end") {
        queue.push({ sessionId, attemptId, outcome: frame.outcome });
      } else return;
      flush();
    });
    ctx.on("agent/turn-stopping", async () => {
      while (draining) await draining;
      if (failed) throw Error("Kernel stream delivery failed");
    });
  }
  for (const tool of tools) {
    ctx.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      output: {
        schema: { type: "string" },
        render: (_args, value) => [{ type: "text", text: value }],
      },
      async execute(input, exec) {
        const result = await post(
          "call",
          { callId: exec.callId, tool: tool.name, input },
          exec.signal,
        );
        if (result.status !== "succeeded")
          throw Error("Host tool " + result.status);
        return typeof result.output === "string"
          ? result.output
          : JSON.stringify(result.output ?? null);
      },
    });
  }
}

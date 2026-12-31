// @ts-nocheck
// Loaded by the native Harness inside the execution's child process.
export const name = "agent-kernel-host";
export const inject = ["agents", "tools"];
// Keep the three independent grants scoped to their own loopback ports.
// Only JSON requests carry a body. A receipt may return an empty response.
function transport(env, suffix = "") {
    const name = "AGENT_KERNEL_DSH" + suffix;
    const port = Number(env[name + "_PORT"]);
    const token = env[name + "_TOKEN"];
    if (!Number.isInteger(port) || port < 1 || port > 65535 || !token)
        throw Error("Invalid kernel host bridge");
    const authorization = "Bearer " + token;
    return async (path, body, signal, receipt = false) => {
        const res = await fetch(`http://127.0.0.1:${port}/${path}`, {
            method: "POST",
            headers: body ? { authorization, "content-type": "application/json" } : { authorization },
            redirect: "error",
            body: JSON.stringify(body),
            signal,
        });
        if (!res.ok)
            throw Error("Kernel host request failed");
        if (!receipt)
            return res.json();
        await res.body?.cancel();
    };
}
function message(id, text, kind) {
    return { id, role: "user", source: { kind }, content: [{ type: "text", text }] };
}
export async function apply(ctx) {
    const post = transport(process.env);
    const { tools, stream, pooled } = await post("catalog", {});
    const binding = pooled ? installCancellation(ctx, post) : () => undefined;
    if (stream) {
        const queues = new WeakMap();
        ctx.on("agent/assistant-stream", ({ agent, frame }) => {
            const key = binding(agent);
            let current = queues.get(agent);
            if (!current || current.key !== key) {
                current = createStream(post, agent.session.id, key);
                queues.set(agent, current);
            }
            current.push(frame);
        });
        ctx.on("agent/turn-stopping", async ({ agent }) => {
            await queues.get(agent)?.settle();
        });
    }
    if (process.env.AGENT_KERNEL_DSH_STEER_PORT) {
        installSteering(ctx, process.env);
    }
    if (process.env.AGENT_KERNEL_DSH_INJECT_PORT) {
        installPromptInjection(ctx, process.env, binding, pooled);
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
                const result = await post("call", {
                    sessionId: exec.agent?.session.id,
                    key: binding(exec.agent),
                    callId: exec.callId,
                    tool: tool.name,
                    input,
                }, exec.signal);
                if (result.status !== "succeeded")
                    throw Error("Host tool " + result.status);
                return typeof result.output === "string"
                    ? result.output
                    : JSON.stringify(result.output ?? null);
            },
        });
    }
}
// Optional, per-execution loopback host. A pre-step may already have
// claimed its inbox. At the final boundary native steer wakes that same
// turn, even when the previous model response contained no tool calls.
export function installSteering(ctx, env) {
    const post = transport(env, "_STEER");
    let root;
    async function pull(boundary, signal) {
        const items = await post("v1/steer/" + boundary, undefined, signal);
        return items.map(({ id, text }) => message(id, text, "user"));
    }
    ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
        root ??= agent;
        const decision = await next();
        if (agent !== root || decision.kind !== "enter")
            return decision;
        const batch = await pull("step", signal);
        const ids = new Set(decision.messages.map((message) => message.id));
        const extra = batch.filter((message) => !ids.has(message.id));
        return { ...decision, messages: [...decision.messages, ...extra] };
    });
    ctx.on("agent/turn-stopping", async ({ agent, signal }) => {
        if (agent !== root)
            return;
        for (const message of await pull("stop", signal))
            agent.steer(message);
    });
}
// Prompt injection is a durable model-facing inbox. The pre-step reads FIFO
// items without waking a run. They are acknowledged only after the provider
// emits an assistant stream frame, which proves the model request was accepted.
export function installPromptInjection(ctx, env, getKey = () => undefined, pooled = false) {
    const post = transport(env, "_INJECT");
    let root;
    const pending = new WeakMap();
    async function pull(agent, key, signal) {
        const items = await post("v1/inject/step", { sessionId: agent.session?.id, key }, signal);
        if (!Array.isArray(items))
            throw Error("Invalid prompt injection batch");
        return items.map((item) => message(item.clientRequestId ?? item.id, item.text, "injected"));
    }
    function acknowledge(agent, { key, items }) {
        return post("v1/inject/apply", {
            sessionId: agent.session?.id,
            key,
            clientRequestIds: items.map((item) => item.id),
        }, undefined, true);
    }
    async function flush(agent, key) {
        const batch = pending.get(agent);
        if (!batch)
            return;
        if (batch.key !== key) {
            pending.delete(agent);
            return;
        }
        if (batch.ack) {
            await batch.ack;
            pending.delete(agent);
            if (batch.failure)
                throw batch.failure;
        }
    }
    ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
        root ??= agent;
        const decision = await next();
        const key = getKey(agent);
        if ((pooled ? !key : agent !== root) || decision.kind !== "enter")
            return decision;
        await flush(agent, key);
        const batch = await pull(agent, key, signal);
        const seen = new Set(decision.messages.map((message) => message.id));
        const extra = batch.filter((message) => message.id && !seen.has(message.id));
        if (extra.length)
            pending.set(agent, { key, items: extra });
        return { ...decision, messages: [...decision.messages, ...extra] };
    });
    // DSH emits stream chunks without awaiting listeners. Claim the batch
    // synchronously and join its single request before another step or exit.
    ctx.on("agent/assistant-stream", ({ agent, frame }) => {
        const batch = pending.get(agent);
        if (!batch || frame?.type !== "chunk" || batch.key !== getKey(agent))
            return;
        batch.ack ??= acknowledge(agent, batch).catch((error) => { batch.failure = error; });
        return batch.ack;
    });
    ctx.on("agent/turn-stopping", ({ agent }) => flush(agent, getKey(agent)));
}
// SDK RPC cancellation only abandons a request. Inside the native process a
// per-agent cancel stops the actual model/tool work without closing peer lanes.
function installCancellation(ctx, post) {
    const bindings = new WeakMap();
    ctx.on("agent/status", ({ agent, status }) => {
        if (status !== "idle")
            return;
        bindings.get(agent)?.controller.abort();
        bindings.delete(agent);
    });
    ctx.on("agent/pre-step", async ({ agent, signal }, next) => {
        if (!bindings.has(agent)) {
            const sessionId = agent.session.id;
            const { key, cancel } = await post("bind", { sessionId }, signal);
            signal.throwIfAborted();
            const controller = new AbortController();
            bindings.set(agent, { controller, key });
            async function watch() {
                if (cancel)
                    return;
                while (!controller.signal.aborted) {
                    const reply = await post("monitor", { sessionId, key }, controller.signal);
                    if (reply.cancel)
                        return;
                }
            }
            // A detached control link must fail closed, never affect a later turn.
            function stop() {
                if (!controller.signal.aborted && agent.status === "running")
                    agent.cancel({ kind: "user" });
            }
            void watch()
                .then(stop, stop)
                .catch(() => { });
        }
        return next();
    });
    return (agent) => bindings.get(agent)?.key;
}
// One slow stream should not block another session's turn boundary. A fresh
// generation also fences end markers still in flight after a cancellation.
function createStream(post, sessionId, key) {
    const queue = [];
    let draining, failed = false;
    async function drain() {
        while (queue.length) {
            await post("frames", { frames: queue.splice(0, 64) });
        }
    }
    function flush() {
        if (draining || failed || !queue.length)
            return;
        draining = drain()
            .catch(() => {
            failed = true;
            queue.length = 0;
        })
            .finally(() => {
            draining = undefined;
            flush();
        });
    }
    return {
        key,
        push(frame) {
            if (failed)
                return;
            const { attemptId } = frame;
            if (frame.type === "chunk" && frame.chunk.type === "text-delta") {
                const last = queue.at(-1);
                if (last?.text !== undefined &&
                    last.attemptId === attemptId &&
                    last.text.length < 8192)
                    last.text += frame.chunk.text;
                else
                    queue.push({ sessionId, key, attemptId, text: frame.chunk.text });
            }
            else if (frame.type === "end") {
                queue.push({ sessionId, key, attemptId, outcome: frame.outcome });
            }
            else
                return;
            flush();
        },
        async settle() {
            while (draining)
                await draining;
            if (failed)
                throw Error("Kernel stream delivery failed");
        },
    };
}

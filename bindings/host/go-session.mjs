import { createHmac, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { decide, newPolicy } from "./rust-policy.mjs";
import { frame, gateway } from "./exchange.generated.mjs";
import { boundedBody } from "./workspace-validation.mjs";
let contract;
const policy = () => (contract ??= decide("workspace", "go", null));
function match({ origin, pathname }) {
    const { origin: trusted, endpoints } = policy();
    return origin === trusted && endpoints.find(({ path }) => pathname === path || pathname.startsWith(path + "/"));
}
export const isOpenCodeGo = endpoint => !!match(endpoint);
// Derive the same opaque identifier for Responses and Chat Completions.
// No URL, key, conversation or digest crosses the policy boundary.
export function sessionHeaders(endpoint, credential, conversationId) {
    const url = new URL(endpoint), rules = policy();
    const header = match(url) ? rules.goHeader : rules.loopback.includes(url.hostname) && rules.localHeader;
    if (!header)
        return {};
    const token = createHmac("sha256", credential)
        .update("ark:session:v1\0").update(conversationId || randomUUID()).digest("hex");
    return { [header]: token };
}
async function forward(exchange, stream, res, signal) {
    async function send(batch) {
        for (const event of batch.events) {
            signal.throwIfAborted();
            if (!res.write(frame(event)))
                await once(res, "drain", { signal });
        }
        if (batch.terminal)
            return batch.failure ?? (batch.completed ? "completed" : "INVALID_REQUEST");
    }
    for await (const chunk of stream) {
        signal.throwIfAborted();
        const result = await send(exchange.feed(chunk));
        if (result)
            return result;
    }
    signal.throwIfAborted();
    return send(exchange.finish());
}
// One short-lived loopback route per DSH chat turn. Keep the upstream key
// outside the bridge environment. No tools, redirects or automatic retries.
export async function openGoChat({ baseUrl, credential, model, sessionId, signal, circuit, classify, deferUntil, }) {
    const url = new URL(baseUrl), route = match(url), rules = policy();
    if (!route?.responses || url.pathname.replace(/\/$/, "") !== route.path ||
        url.search || url.hash || url.username || url.password || !credential || !sessionId || !model)
        throw Error("Invalid Go chat configuration");
    const endpoint = url.origin + route.path + "/responses";
    const bearer = randomUUID();
    const shutdown = new AbortController();
    let used = false, failure;
    const server = createServer(async (req, res) => {
        const deny = (status) => {
            if (!res.headersSent)
                res.writeHead(status);
            res.end();
        };
        if (req.method !== "POST" ||
            req.url !== "/v1/responses" ||
            req.headers.authorization !== "Bearer " + bearer)
            return deny(403);
        if (used)
            return deny(409);
        used = true;
        let exchange, ticket, result = "TRANSPORT", retry;
        const closed = new AbortController();
        res.once("close", () => {
            if (!res.writableEnded)
                closed.abort();
        });
        const timeout = AbortSignal.timeout(rules.timeout);
        const stop = AbortSignal.any([signal, closed.signal, shutdown.signal, timeout]);
        try {
            const text = await boundedBody(req, rules.requestBytes);
            if (text === null)
                return deny(413);
            try {
                const body = JSON.parse(text);
                if (body.tools !== undefined && (!Array.isArray(body.tools) || body.tools.length))
                    throw TypeError("Unexpected tool configuration");
                exchange = gateway(newPolicy(), { ...rules.route, model }).prepare(body);
                // Keep the provider default when DSH did not supply an output limit.
                if (body.max_output_tokens == null)
                    delete exchange.payload.max_output_tokens;
            }
            catch {
                failure = "INVALID_REQUEST";
                return deny(400);
            }
            stop.throwIfAborted();
            ticket = circuit.admit();
            if (!ticket.allowed) {
                failure = ticket.failure;
                return deny(400);
            }
            const response = await fetch(endpoint, {
                method: "POST",
                signal: stop,
                redirect: "error",
                headers: {
                    authorization: "Bearer " + credential,
                    "content-type": "application/json",
                    accept: "text/event-stream",
                    ...sessionHeaders(endpoint, credential, sessionId),
                },
                body: JSON.stringify(exchange.payload),
            });
            if (!response.ok || !response.body) {
                retry = response.headers.get("retry-after");
                if (response.status === 429 && retry && retry.length <= 128) {
                    const now = Date.now();
                    const at = /^\d+$/u.test(retry) ? now + Number(retry) * 1000 : Date.parse(retry);
                    if (Number.isFinite(at) && at > now)
                        deferUntil?.(Math.min(at, now + rules.maxCooldown));
                }
                const decoder = new TextDecoder();
                let text = "";
                if (response.body)
                    for await (const chunk of response.body) {
                        text += decoder.decode(chunk.subarray(0, 32768), { stream: true });
                        if (text.length > 8192)
                            break;
                    }
                text += decoder.decode();
                let data;
                try {
                    data = JSON.parse(text);
                }
                catch {
                    data = text.slice(0, 2048);
                }
                failure = result = classify(response.status, data);
                return deny(400);
            }
            res.writeHead(200, { "content-type": "text/event-stream" });
            result = await forward(exchange, response.body, res, stop);
            if (result !== "completed")
                failure = result;
            res.end();
        }
        catch {
            if (timeout.aborted)
                failure = result = "TIMEOUT";
            else if (stop.aborted)
                result = "cancelled";
            else
                failure = result = "TRANSPORT";
            deny(400);
        }
        finally {
            exchange?.cancel();
            if (ticket?.allowed)
                ticket.finish(result, retry);
        }
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    return {
        env: {
            DSH_OPENAI_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1",
            DSH_OPENAI_API_KEY: bearer,
            NO_PROXY: "127.0.0.1,localhost",
        },
        failure: () => failure,
        async close() {
            shutdown.abort();
            const end = new Promise((resolve) => server.close(resolve));
            server.closeAllConnections();
            await end;
        },
    };
}
//# sourceMappingURL=go-session.mjs.map
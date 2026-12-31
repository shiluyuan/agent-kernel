import { once } from "node:events";
import { decide } from "./rust-policy.mjs";
import { accessPolicy, boundedBody } from "./workspace-validation.mjs";
import { fail } from "./storage/store-values.mjs";
let rules;
const policy = () => (rules ??= decide("workspace", "http", null));
function id(value) {
    if (typeof value !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(value))
        fail("INVALID");
    return value;
}
export async function read(req) {
    if (req.headers["content-type"]?.split(";")[0].trim() !== "application/json")
        fail("INVALID");
    const bytes = await boundedBody(req, policy().requestBytes);
    if (!bytes)
        fail("TOO_LARGE");
    try {
        const body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
        if (body && typeof body === "object" && !Array.isArray(body))
            return body;
    }
    catch { }
    fail("INVALID");
}
async function stream(host, scope, after, format, res, recheck) {
    const controller = new AbortController(), { signal } = controller;
    res.once("close", () => controller.abort());
    await host.history(scope, { after, limit: 1 });
    await recheck();
    if (res.destroyed)
        return;
    res.writeHead(200, { "Content-Type": "text/event-stream", "X-Accel-Buffering": "no" });
    res.write(": connected\n\n");
    let checking = false;
    const ping = setInterval(async () => {
        if (checking)
            return;
        checking = true;
        try {
            await recheck();
            if (!signal.aborted && !res.writableNeedDrain)
                res.write(": heartbeat\n\n");
        }
        catch {
            controller.abort();
            res.end();
        }
        finally {
            checking = false;
        }
    }, policy().heartbeat);
    try {
        for await (const page of host.pages(scope, { after, signal })) {
            await recheck();
            if (signal.aborted)
                return;
            const batch = format === "page";
            const frames = batch ? [{ events: page.events, nextCursor: page.nextCursor }] : page.events;
            for (const frame of frames) {
                const cursor = batch ? page.cursor : frame.sequence;
                if (!res.write("id: " + cursor + "\ndata: " + JSON.stringify(frame) + "\n\n")) {
                    await once(res, "drain", { signal });
                    await recheck();
                }
            }
        }
    }
    finally {
        clearInterval(ping);
        controller.abort();
        res.end();
    }
}
const string = value => typeof value === "string";
function resolution({ requestId, optionId, answers }) {
    if (!string(requestId) || requestId.length > policy().requestIdChars ||
        (optionId !== undefined && !string(optionId)))
        fail("INVALID");
    if (answers !== undefined && (!answers || typeof answers !== "object" || Array.isArray(answers) ||
        !Object.values(answers).every(v => string(v) || (Array.isArray(v) && v.every(string)))))
        fail("INVALID");
    return { requestId, optionId, answers };
}
// Always authenticate before parsing a body. Only the explicit workspace
// route accepts a product principal instead of the single owner's ID.
function endpoint(authenticate, service, host, backend, authorize) {
    const { permits, guard } = accessPolicy((s, action) => authorize === undefined || authorize(s, action));
    const codes = service ? policy().workspace : policy().host;
    const type = service ? "application/json" : "application/json; charset=utf-8";
    return async (req, res) => {
        const reply = (status, data) => res.writeHead(status, { "Content-Type": type }).end(JSON.stringify(data));
        res.setHeader("Cache-Control", "no-store");
        try {
            const url = () => new URL(req.url, "http://localhost");
            const path = service && url().pathname.match(/^\/workspace\/([a-zA-Z]+)$/);
            if (service && (req.method !== "POST" || !path))
                fail("NOT_FOUND");
            let principal;
            try {
                principal = await authenticate(req);
            }
            catch {
                fail("DENIED");
            }
            if (service) {
                if (!principal?.actorId || !principal.ownerId)
                    fail("DENIED");
                return reply(200, await service.call(principal, path[1], await read(req)));
            }
            const ownerId = principal;
            if (!string(ownerId) || !ownerId.trim())
                fail("DENIED");
            const { pathname, searchParams } = url();
            if (req.method === "GET" && pathname === "/sessions") {
                const sessions = [];
                for (const row of await host.sessions(ownerId))
                    if (await permits({ ownerId, sessionId: row.sessionId }, "history"))
                        sessions.push(row);
                return reply(200, { sessions, backend });
            }
            const events = pathname === "/events";
            if (req.method === "GET" && (pathname === "/history" || events)) {
                const scope = { ownerId, sessionId: id(searchParams.get("sessionId")) };
                await guard(scope, "history");
                const raw = (events && req.headers["last-event-id"]) || searchParams.get("after") || "0";
                const after = Number(raw);
                if (!/^(0|[1-9][0-9]{0,15})$/.test(raw) || !Number.isSafeInteger(after))
                    fail("INVALID");
                if (events)
                    return await stream(host, scope, after, searchParams.get("format"), res, async () => {
                        if ((await authenticate(req)) !== ownerId)
                            fail("DENIED");
                        await guard(scope, "history");
                    });
                const page = await host.history(scope, { after });
                await guard(scope, "history");
                return reply(200, page);
            }
            const { commands } = policy();
            if (req.method !== "POST" || !Object.hasOwn(commands, pathname))
                return reply(404, { error: "NOT_FOUND" });
            const command = commands[pathname];
            const body = await read(req);
            const scope = { ownerId, sessionId: id(body.sessionId) };
            await guard(scope, command.action);
            for (const name of command.ids)
                id(body[name]);
            const { runId, clientRequestId, input } = body;
            const arg = command.method === "cancel" ? runId : command.method === "start"
                ? { input, clientRequestId } : { runId, clientRequestId, ...resolution(body) };
            return reply(command.status, await host[command.method](scope, arg));
        }
        catch (err) {
            if (res.headersSent || res.destroyed)
                return res.end();
            const code = string(err?.code) && Object.hasOwn(codes, err.code) ? err.code : "HOST_ERROR";
            reply(codes[code] ?? 500, { error: code });
        }
    };
}
export function createHostApi({ host, authenticate, backend, authorize }) {
    if (typeof authenticate !== "function")
        throw TypeError("Missing authenticate");
    return endpoint(authenticate, null, host, backend, authorize);
}
export function createWorkspaceApi({ service, authenticate }) {
    if (typeof authenticate !== "function" || typeof service?.call !== "function")
        throw TypeError("Authentication and service required");
    return endpoint(authenticate, service);
}
//# sourceMappingURL=http.mjs.map
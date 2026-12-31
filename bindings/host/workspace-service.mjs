import { decide } from "./rust-policy.mjs";
import { periodic, workspaceAccess } from "./workspace-access.mjs";
import { revisionPolicy, validateRevision } from "./answer-versions.mjs";
import { randomUUID } from "node:crypto";
import { resolveDecision } from "./decisions.mjs";
import { digest, fail, id, json, key } from "./storage/store-values.mjs";
import { accessPolicy, validateControl, validateDecision, validateReorder, validateTurn } from "./workspace-validation.mjs";
export { workspaceAccess };
export { createWorkspaceApi } from "./http.mjs";
function injectionFacts(task) {
    return [
        task.features?.has("prompt-injection"), task.backend === "claude",
        task.client?.supportsPromptInjection === true, typeof task.client?.injectPrompt === "function",
    ];
}
let contract;
const servicePolicy = () => (contract ??= decide("workspace", "service", null));
async function filter(items, permits) {
    const allowed = [];
    for (const item of items)
        if (await permits(item))
            allowed.push(item);
    return allowed;
}
const commandKey = (s, r) => digest([s.ownerId, s.actorId, s.sessionId, r.clientRequestId]);
export function createWorkspaceService({ host, authorize, visibleSessionIds, prepareTurn, context, prepareResume, pollMs = 500, queueMs = 86400000, onError = () => { }, }) {
    const api = host?.[workspaceAccess], rules = servicePolicy();
    if (context && (!context.usesStore(api?.store) || prepareResume))
        throw TypeError("Use a single workspace store and either reconstructed history or native resume");
    if (!api ||
        [visibleSessionIds, prepareTurn, prepareResume, onError].some((f) => f !== undefined && typeof f !== "function") ||
        typeof authorize !== "function" ||
        ![pollMs, queueMs].every(Number.isSafeInteger) ||
        !decide("workspace", "options", { poll: pollMs, queue: queueMs, now: Date.now() }))
        throw TypeError("Invalid workspace service");
    const { store } = api, ws = store.workspace, ops = store.operations;
    if (!ws || !ops || !store.results)
        throw TypeError("Workspace store required");
    const { grants, permits, guard } = accessPolicy(authorize, visibleSessionIds, rules.routes);
    const revisions = revisionPolicy({ store, guard, context });
    let closed = false, cleanup = 0;
    async function prepare(s, p) {
        await guard(s, "submitTurn", p);
        const revision = await revisions.prepare(s, p);
        const settings = await api.configure({ ...s });
        if (!settings?.execution?.backend)
            fail("DENIED");
        if (!prepareTurn && rules.prepare.some(k => p[k]?.length))
            fail("UNSUPPORTED");
        let resolved, resume;
        if (p.resumeRunId !== undefined) {
            if (typeof prepareResume !== "function")
                fail("UNSUPPORTED");
            for (const action of rules.resume)
                await guard(s, action, p);
            await guard(s, "delivery", { sessionId: s.sessionId, runId: p.resumeRunId });
            const previous = await ops.previous(s, p.resumeRunId);
            resolved = await prepareResume({ ...s }, structuredClone(previous), settings);
            if (!resolved)
                fail("DENIED");
            id(resolved.checkpointId);
            resume = {
                runId: p.resumeRunId,
                questionId: previous.turn.questionId,
                proof: digest(previous),
            };
        }
        else
            resolved = prepareTurn
                ? await prepareTurn({ ...s }, structuredClone(p), settings)
                : { input: p.text, settings };
        if (!resolved?.settings?.execution?.backend)
            fail("DENIED");
        if (p.useMemory !== undefined && !context)
            fail("UNSUPPORTED");
        const scoped = context && !resume
            ? await context.prepare(s, p, resolved.settings, revision?.prior, resolved.input)
            : null;
        const { input, settings: bound } = scoped ?? resolved;
        const { configRevision } = resolved;
        validateTurn({ text: input, clientRequestId: p.clientRequestId });
        if (s.sessionId.length > rules.maxSession)
            fail();
        if (p.expectedConfigRevision !== undefined && configRevision !== p.expectedConfigRevision)
            fail("CONFLICT");
        const info = {};
        for (const k of rules.sessionFields) {
            if (!p[k]?.length)
                continue;
            if (!Array.isArray(resolved[k]) || json(resolved[k]) !== json(p[k]))
                fail("CONFLICT");
            info[k] = p[k];
        }
        if (configRevision !== undefined)
            info.configRevision = id(configRevision);
        if (p.modelId !== undefined && p.modelId !== bound.execution.model)
            fail("CONFLICT");
        if (bound.execution.model)
            info.modelId = bound.execution.model;
        if (resume)
            info.resumeRunId = resume.runId;
        if (scoped)
            info.contextRevision = scoped.contextRevision;
        // Store only the digest of the expanded prompt, never duplicate resolved
        // file contents or private execution configuration in an operation body.
        const binding = digest([
            input,
            JSON.parse(JSON.stringify(resolved.settings.execution)),
            scoped?.memoryBinding ?? null,
            !!bound.resume,
            ...(bound.resumeRevision !== undefined || bound.resetNativeSession
                ? [bound.resumeRevision ?? null, !!bound.resetNativeSession]
                : []),
        ]);
        return { settings: bound, input, binding, revision, contextFence: scoped?.contextFence, resume, info };
    }
    async function admit(s, p, sub, prepared) {
        const { input, settings, info, revision, contextFence, resume } = prepared;
        const { receipt, signature, queued } = sub;
        if (queued) {
            if (sub.body.binding !== prepared.binding)
                fail("CONFLICT");
            if (rules.recheck.some(k => info[k] !== receipt[k]))
                fail("CONFLICT");
        }
        await guard(s, "submitTurn", p);
        if (resume)
            await guard(s, "resume", p);
        if (revision)
            await revisions.check(s, p);
        if (contextFence)
            await context.assertFresh(s, contextFence);
        await api.admit(s, { input, clientRequestId: commandKey(s, p) }, {
            actorId: s.actorId, text: p.text || "Attached files", settings,
            submission: { revision, contextFence, resume, receipt, signature, queued },
        });
        return ops.receipt(s, p, signature);
    }
    const activeRun = async (s) => (await store.history(s, { limit: 1 })).active;
    function local(s, run) {
        try {
            return api.local(s, run);
        }
        catch { }
    }
    // Keep the origin permission separate from the adapter permission. For
    // older rows reconstruct the documented request and verify its digest.
    async function allowInjection(s, body, signature) {
        const { runId, clientRequestId, text, via, source, ...options } = body;
        const direct = { sessionId: s.sessionId, runId, clientRequestId, text };
        const insert = { ...options, sessionId: s.sessionId, clientRequestId, text, mode: "insert" };
        const submit = via === "submitTurn" || (!via && signature === digest(["submitTurn", insert]));
        if (!submit && via !== "injectPrompt" && signature !== digest(["promptInjection", direct]))
            return false;
        if (!await permits(s, submit ? "submitTurn" : "injectPrompt", submit ? insert : direct))
            return false;
        return permits(s, rules.dispatch.injection[0], { runId, clientRequestId, text, source });
    }
    // User insertions and control requests share the receipt and lease fence.
    // Only a known local adapter can opt out of native injection immediately.
    async function enqueue(s, p, injection, signature, lease) {
        validateControl(p, injection);
        await guard(s, injection ? "promptInjection" : p.type, p);
        const insert = signature !== undefined;
        signature ??= digest([injection ? "promptInjection" : "submitControl", p]);
        const old = await ops.receipt(s, p, signature);
        if (old)
            return old;
        lease ??= await activeRun(s);
        const { runId, clientRequestId, text } = p;
        if (lease?.runId !== runId)
            fail("STALE_LEASE");
        if (!injection && rules.controls.includes(p.type))
            validateDecision(p, await ws.pendingRequests(s));
        const receipt = { sessionId: s.sessionId, runId, clientRequestId, state: "submitted" };
        if (!injection)
            return ops.enqueue(s, { signature, lease, receipt, kind: p.type, body: p, ttl: rules.controlMs });
        const task = local(s, runId);
        receipt.delivery = "deferred";
        return ops.enqueue(s, {
            signature, lease, receipt, kind: "injection", ttl: queueMs,
            body: insert ? { ...p, source: "user", via: "submitTurn" }
                : { runId, clientRequestId, text, source: "user", via: "injectPrompt" },
            deferred: !!task && !decide("inbox", "supports", injectionFacts(task)),
        });
    }
    async function submit(s, p) {
        validateTurn(p);
        validateRevision(p);
        if (p.revise)
            await revisions.check(s, p);
        const signature = digest(["submitTurn", p]), old = await ops.receipt(s, p, signature);
        if (old)
            return old;
        try {
            if (p.mode === "insert") {
                const target = await activeRun(s);
                if (!target)
                    fail("STALE_LEASE");
                return await enqueue(s, { ...p, runId: target.runId }, true, signature, target);
            }
            const ready = await prepare(s, p);
            const receipt = {
                sessionId: s.sessionId,
                clientRequestId: p.clientRequestId,
                questionId: ready.resume?.questionId ??
                    (p.revise?.kind === "regenerate" ? p.revise.questionId : randomUUID()),
                ...ready.info,
            };
            if (p.mode === "queue") {
                if (api.draining)
                    fail("CLOSED");
                return await ops.enqueue(s, {
                    signature,
                    body: { input: p, binding: ready.binding },
                    receipt: { ...receipt, state: "queued" },
                    ttl: queueMs,
                });
            }
            return await admit(s, p, { signature, receipt }, ready);
        }
        catch (error) {
            // A concurrent admission may advance the context cursor after our initial lookup.
            if (!["CONFLICT", "BUSY"].includes(error?.code))
                throw error;
            await guard(s, "submitTurn", p);
            if (p.revise)
                await revisions.check(s, p);
            const existing = await ops.receipt(s, p, signature);
            if (!existing)
                throw error;
            return existing;
        }
    }
    async function dispatch(lease, op) {
        try {
            if (!(await ops.claim(lease, op)))
                return;
        }
        catch (e) {
            if (e.code === "STALE_LEASE")
                return;
            throw e;
        }
        const { scope: s, body: p, kind } = op;
        let started = false, state, error;
        try {
            if ((await ops.now()) >= op.expires)
                return ops.settle(op, "expired");
            const t = api.local(s, p.runId);
            if (t.lease !== lease || t.settled || t.stopping)
                fail("STALE_LEASE");
            if (typeof kind !== "string" || !Object.hasOwn(rules.dispatch, kind) ||
                (kind !== "injection" && p.type !== kind))
                fail("CONFLICT");
            if (kind === "injection") {
                if (!await allowInjection(s, p, op.signature))
                    fail("DENIED");
            }
            else
                for (const action of rules.dispatch[kind])
                    await guard(s, action, p);
            // No await between the final generation/TTL check and adapter handoff.
            if (!(await store.heartbeat(lease)))
                fail("STALE_LEASE");
            const live = (await ops.now()) < op.expires;
            const action = decide("workspace", "dispatch", {
                kind, live, current: t.lease === lease && !t.settled && !t.stopping,
                injection: kind === "injection" ? injectionFacts(t) : undefined,
                steer: kind === "steer" && !!t.features?.has("steer") && typeof t.client?.steerAndWait === "function",
                sameTurn: t.nativeTurnId === p.expectedTurnId,
            });
            if (action === "resolve")
                validateDecision(p, [...t.offers.values()]);
            const invoke = {
                inject: () => t.client.injectPrompt(p.text, p.clientRequestId),
                cancel: () => api.stop(t),
                steer: () => t.client.steerAndWait(p.expectedTurnId, p.text, commandKey(s, p)),
                resolve: () => resolveDecision(t, { ...p, clientRequestId: commandKey(s, p) }),
            };
            if (!Object.hasOwn(invoke, action))
                fail(action);
            started = true;
            const reply = await invoke[action]();
            if (action === "inject" || action === "steer")
                state = reply?.state;
        }
        catch (cause) {
            error = cause ?? Error("operation failed");
        }
        // Settlement failures must not be reclassified as transport failures.
        const plan = decide("inbox", "dispatch", {
            kind, started, failed: error !== undefined,
            stale: error?.code === "STALE_LEASE",
            unsupported: error?.code === "UNSUPPORTED" || error?.kind === "unsupported_capability",
            state: ["accepted", "applied", "rejected", "unconfirmed"].includes(state) ? state : null,
        });
        if (!plan)
            return;
        if (plan.defer)
            return ops.deferPromptInjection(s, op, p, error.code ?? error.kind ?? "VERIFY_RECEIPT", plan.state);
        return ops.settle(op, plan.state, plan.reason ?? (error ? error.code ?? "DENIED" : undefined));
    }
    async function queue(op) {
        const { scope: s, body: { input: p }, } = op;
        try {
            if ((await ops.now()) >= op.expires)
                return ops.settle(op, "expired");
            const prepared = await prepare(s, p);
            await admit(s, p, { ...op, queued: true }, prepared);
        }
        catch (e) {
            if (rules.retry.includes(e.code))
                return;
            if (rules.reject.includes(e.code))
                return ops.settle(op, "rejected", e.code);
            throw e;
        }
    }
    // One serial input stream per lease. Independent controls use their
    // operation as key and can finish even when an input callback is slow.
    const active = new Map();
    function start(token, job) {
        if (active.has(token))
            return;
        active.set(token, job().catch(onError).finally(() => active.delete(token)));
    }
    async function pump() {
        for (const lease of api.running()) {
            const inbox = [];
            for (const op of await ops.waiting(lease)) {
                if (closed)
                    break;
                if (op.kind === "injection")
                    inbox.push(op);
                else
                    start(op, () => dispatch(lease, op));
            }
            if (inbox.length)
                start(key(lease), async () => {
                    for (const op of inbox) {
                        if (closed)
                            break;
                        await dispatch(lease, op);
                    }
                });
        }
        if (!api.draining && !closed) {
            for (const op of await ops.waiting()) {
                if (closed || api.draining)
                    break;
                try {
                    await queue(op);
                }
                catch (e) {
                    onError(e);
                }
            }
        }
        if (Date.now() - cleanup >= rules.cleanupMs) {
            await ops.expire();
            cleanup = Date.now();
        }
    }
    const worker = periodic(pump, pollMs, onError);
    async function describe(s, p) {
        const active = await activeRun(s);
        const readable = await permits(s, "readTurnWindow", p);
        const task = active && local(s, active.runId);
        const checks = decide("inbox", "controls", {
            running: !!active, draining: !!api.draining, readable,
            history: !!context, resume: !!prepareResume, prepare: !!prepareTurn,
            steer: !!task?.features?.has("steer") && !!task.nativeTurnId,
        });
        const capabilities = {};
        for (const [name, guards] of Object.entries(checks)) {
            capabilities[name] = guards !== null;
            for (const action of guards ?? []) {
                const request = action === "submitTurn" ? { ...p, mode: name }
                    : ["promptInjection", "cancel"].includes(action) ? { ...p, runId: active.runId } : p;
                if (!(await permits(s, action, request))) {
                    capabilities[name] = false;
                    break;
                }
            }
        }
        const out = { sessionId: s.sessionId, active: active ? { runId: active.runId } : null, version: 1, capabilities };
        if (capabilities.steer)
            out.expectedTurnId = task.nativeTurnId;
        return out;
    }
    function visible(s, rows) {
        return filter(rows, ({ sessionId }) => permits({ ...s, sessionId }, "readTurnWindow"));
    }
    async function pending(s, rows) {
        return filter(await visible(s, rows), async (row) => {
            const who = { ...s, sessionId: row.sessionId };
            const body = { runId: row.runId, requestId: row.data.requestId };
            return await permits(who, "submitControl", body) &&
                permits(who, row.type === "approval.requested" ? "approve" : "answer", body);
        });
    }
    async function workspace(s, p, method, route) {
        // A product may reuse and mutate the same grant list while a read is in flight.
        if (route.scope === "directory" && visibleSessionIds)
            s.visibleSessionIds = (await grants(s)).slice();
        if (method === "pendingRequests")
            return pending(s, await ws.pendingRequests(s));
        const out = await ws[method](s, p);
        if (route.scope === "directory") {
            out.items = await visible(s, out.items);
            if (out.removed) {
                const rows = await visible(s, out.removed.map(sessionId => ({ sessionId })));
                out.removed = rows.map(r => r.sessionId);
            }
        }
        if (method !== "readTurnWindow")
            return out;
        out.pendingRequests = await pending(s, out.pendingRequests);
        const queue = await ops.queueSnapshot(s);
        out.queued = queue.items;
        out.queuedRevision = queue.revision;
        const active = await activeRun(s);
        if (active?.runId)
            out.promptInjections = await ops.promptInjections(s, active.runId, undefined, allowInjection);
        const summaries = await store.results.summaries(s, out.items.map(row => row.runId));
        for (const [i, row] of out.items.entries()) {
            const { delivery, files } = summaries[i];
            row.delivery = delivery;
            row.ownTurn = row.authorId === s.actorId;
            row.files = await filter(files, f => permits(s, "readResult", { sessionId: s.sessionId, runId: row.runId, ...f }));
        }
        return out;
    }
    async function results(s, p, method, route) {
        if (route.files) {
            await api.supervisor?.requireDelivery(s, p.runId);
            const files = p.files ?? [];
            if (!Array.isArray(files) || files.length > rules.maxShareFiles)
                fail();
            await guard(s, "readTurnWindow");
            for (const file of files)
                await guard(s, "readResult", { sessionId: s.sessionId, runId: p.runId,
                    resourceId: file?.resourceId, version: file?.version });
        }
        const out = await store.results[method](s, p);
        if (method === "delivery" && out.canResume) {
            out.canResume = !!prepareResume && !api.draining && await permits(s, "resume", p);
            if (!out.canResume)
                return out;
            try {
                await ops.previous(s, p.runId);
            }
            catch (e) {
                if (e.code !== "CONFLICT")
                    throw e;
                out.canResume = false;
            }
        }
        return out;
    }
    async function operations(s, p, method, { ids, method: name }) {
        if (ids) {
            for (const k of ids)
                id(p[k]);
            if (name === "reorderQueued")
                validateReorder(p);
            await guard(s, method, p);
        }
        return ops[name](s, p);
    }
    const targets = {
        operations, workspace, results, submitTurn: submit, describeSession: describe,
        submitControl: (s, p) => enqueue(s, p, false),
        injectPrompt: (s, p) => enqueue(s, p, true),
        async readPromptInjections(s, p) {
            validateControl({ ...p, clientRequestId: p.clientRequestId ?? "read", text: p.text ?? "read" }, true);
            const rows = await ops.promptInjections(s, p.runId, p.limit, allowInjection);
            await guard(s, "readPromptInjections", p);
            return rows;
        },
        supervisor(s, p, method) {
            if (!api.supervisor)
                fail("UNSUPPORTED");
            return api.supervisor.call(s, method, p);
        },
        async context(s, p, method) {
            if (!context)
                fail("UNSUPPORTED");
            const result = await context[method](s, p);
            await guard(s, "listMemories", {});
            return result;
        },
    };
    // Only a route in the kernel's table may select an adapter. Authorize
    // before reading and again before publication, even for shared results.
    async function call(principal, method, input = {}) {
        if (closed)
            fail("CLOSED");
        if (!principal?.ownerId || !principal.actorId)
            fail("DENIED");
        if (!input || typeof input !== "object" || Array.isArray(input) ||
            Buffer.byteLength(json(input)) > rules.maxInputBytes)
            fail();
        const p = structuredClone(input);
        if (rules.private.some(k => Object.hasOwn(p, k)))
            fail("DENIED");
        const s = { ownerId: id(principal.ownerId), actorId: id(principal.actorId) };
        if (typeof method !== "string" || !Object.hasOwn(rules.routes, method))
            fail("NOT_FOUND");
        const route = rules.routes[method];
        let auth = p;
        if (route.scope === "session")
            s.sessionId = id(p.sessionId);
        if (route.scope === "share") {
            const share = await store.results.resolveShare({ actorId: s.actorId, shareId: p.shareId });
            if (s.ownerId !== share.ownerId || (p.sessionId !== undefined && p.sessionId !== share.sessionId))
                fail("NOT_FOUND");
            s.sessionId = share.sessionId;
            auth = { ...p, share };
        }
        async function authorizeRoute() {
            await guard(s, method, auth);
            if (route.history)
                await guard(s, "readTurnWindow");
        }
        await authorizeRoute();
        const out = await targets[route.target](s, p, method, route);
        if (route.post)
            await authorizeRoute();
        if (s.visibleSessionIds) {
            const current = new Set(await grants(s));
            if (s.visibleSessionIds.some(key => !current.has(key)))
                fail("DENIED");
        }
        return out;
    }
    return {
        call,
        flush: worker.flush,
        async close() {
            closed = true;
            await worker.close();
            await Promise.allSettled(active.values());
        },
    };
}
//# sourceMappingURL=workspace-service.mjs.map
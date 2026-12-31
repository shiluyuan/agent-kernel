import { decide } from "./rust-policy.mjs";
import { envelope, textSize } from "./storage/store-values.mjs";
import { periodic, workspaceAccess } from "./workspace-access.mjs";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { observe, recordDecision, resolveDecision } from "./decisions.mjs";
import { createToolHandler } from "./tools.mjs";
import { bindRuntime } from "./native-resume.mjs";
export { createToolHandler };
const fail = (code) => {
    throw Object.assign(Error(code), { code });
};
const entry = (runId, type, data) => ({
    runId,
    type,
    data,
    createdAt: new Date().toISOString(),
});
const terminal = (runId, status, code) => entry(runId, "run.status", { status, ...(code ? { code } : {}) });
function projectMessage(fact) {
    if (!observe(fact).publish)
        return [];
    const { messageId, role, text } = fact.data;
    return [{ type: fact.type, data: { messageId, role, text } }];
}
// The caller authenticates the owner. Policy and executable selection stay on
// the server. The store is explicitly owned and closed by the embedding app.
export async function createAgentHost({ store, createClient, configure, project = projectMessage, invokeTool, supervisor, leaseMs = 60_000, onError = () => { }, }) {
    if (!store || typeof createClient !== "function" || typeof configure !== "function")
        throw TypeError("store, createClient and configure are required");
    const rules = decide("workspace", "lease", Number.isSafeInteger(leaseMs) ? leaseMs : null);
    if (!rules)
        throw RangeError("leaseMs");
    if (supervisor && !supervisor.usesStore(store))
        throw TypeError("Supervisor store mismatch");
    if (supervisor && invokeTool)
        invokeTool = supervisor.protectTool(invokeTool);
    const tasks = new Map(), starting = new Set();
    let closed = false, draining = false, closing;
    function local(scope, runId) {
        const task = tasks.get(runId);
        if (!task || task.lease.sessionId !== scope.sessionId || task.lease.ownerId !== scope.ownerId)
            fail("STALE_LEASE");
        return task;
    }
    async function stop(t) {
        t.stopping = true;
        t.admission?.abort();
        if (t.started && !t.settled)
            await (t.cancel ??= t.client.cancel());
        // A queued run has not handed input to a worker. Wait for its execution
        // finally block so the terminal Store record is published only after the
        // Rust admission has released its pending slot. Once dispatch has begun,
        // skip this wait because execute() may call stop() while resolving its own
        // completion promise or while the start receipt is still in flight.
        if (!t.dispatched && t.done)
            await t.done;
    }
    async function sweep() {
        await Promise.all([...tasks.values()].map(async (t) => {
            if (t.settled)
                return;
            try {
                if ((await store.heartbeat(t.lease)) === false)
                    fail("STALE_LEASE");
            }
            catch (err) {
                await stop(t).catch(onError);
                if (err.code !== "STALE_LEASE")
                    onError(err);
            }
        }));
        await store.recover({
            ...(store.perLeaseExpiry === true || store.operations
                ? { leaseMs }
                : { before: Date.now() - leaseMs }),
            event: terminal(null, "interrupted"),
        });
    }
    await sweep();
    const heartbeat = periodic(sweep, rules.poll, onError);
    async function execute(t, input, previous, settings) {
        const { lease } = t;
        const { sessionId, runId, executionId, epoch } = lease;
        let writes = Promise.resolve();
        let status = "interrupted", bound;
        try {
            if (t.stopping) {
                status = "cancelled";
                return;
            }
            const clientOptions = {
                ...settings.clientOptions,
                ...(t.admission
                    ? { runtimeOwnerId: lease.ownerId, runtimeSignal: t.admission.signal }
                    : {}),
                invokeTool: createToolHandler(store, lease, invokeTool),
                commitEvent(fact) {
                    // A custom client can overlap callbacks. Observe the previous
                    // durable diagnostic before interpreting a later close frame.
                    const frame = structuredClone(fact);
                    const receipt = writes.then(() => commit(frame));
                    writes = receipt.catch(() => { }); // The caller owns this error and may retry.
                    return receipt;
                },
            };
            async function commit(fact) {
                // Projection must be pure. Only the store can publish, and only a
                // fresh source key can append public events.
                if (fact.type === "run.closed") {
                    const { status } = observe(fact, t.incomplete);
                    await store.commit(lease, fact, [terminal(runId, status, t.incomplete)], {
                        status,
                        // Only this turn's binding is evidence for a successful resume.
                        nativeSessionId: settings.resume ? (bound ?? null) : null,
                    });
                    t.settled = true;
                    return;
                }
                const frames = fact.scope !== "run"
                    ? []
                    : project(fact, lease).map((e) => entry(runId, e.type, e.data));
                const fresh = await store.commit(lease, fact, frames);
                if (!fresh)
                    return;
                recordDecision(t, fact, frames);
                // A session notice cannot downgrade a run. Only explicitly
                // unversioned v1 integrations may omit the run scope.
                const legacy = !Object.hasOwn(fact, "scope") && !Object.hasOwn(fact, "eventVersion");
                if (fact.type === "diagnostic" && (fact.scope === "run" || legacy))
                    t.incomplete = observe(fact, t.incomplete).failure;
                if (fact.type === "run.input_accepted")
                    t.nativeTurnId = fact.data.nativeTurnId;
                if (fact.type === "capabilities.updated")
                    t.features = new Set(fact.data.enabled);
                if (fact.type === "runtime.session_bound") {
                    const expected = previous ?? bound;
                    if (settings.resume && expected && expected !== fact.data.nativeSessionId)
                        fail("CONFLICT");
                    bound = fact.data.nativeSessionId;
                }
            }
            t.backend = settings.execution.backend;
            t.client = await createClient(supervisor ? supervisor.clientOptions(lease, settings, clientOptions) : clientOptions);
            const client = t.client;
            client.completion.catch(() => { });
            if (t.stopping) {
                status = "cancelled";
                return;
            }
            // After handing off the input, lack of a start receipt no longer proves
            // that nothing was executed. Only the worker can confirm that terminal.
            t.dispatched = true;
            await client.start({
                ...settings.execution,
                sessionId,
                runId,
                executionId,
                epoch,
                input,
                ...(previous && settings.resume ? { nativeSessionId: previous } : {}),
            });
            t.started = true;
            if (t.stopping)
                await stop(t);
            status = observe(await client.completion, t.incomplete).status;
        }
        catch (err) {
            const code = err?.code;
            const failure = decide("workspace", "failure", {
                stopping: !!t.stopping, pooled: !!t.admission,
                dispatched: !!t.dispatched, code: rules.errors.includes(code) ? code : null,
            });
            status = failure.status;
            if (failure.report)
                onError(err);
        }
        finally {
            try {
                if (typeof t.client?.close === "function")
                    await t.client.close();
            }
            catch (err) {
                status = "interrupted";
                onError(err);
            }
            await writes;
            if (!t.settled)
                await store.finish(lease, status, [terminal(runId, status, t.incomplete)], status === "succeeded" && settings.resume ? bound : undefined, !t.dispatched && settings.resume ? { notStarted: true } : undefined);
        }
    }
    async function open({ ownerId, sessionId }, { input, clientRequestId }, trusted) {
        if (closed || draining)
            fail("CLOSED");
        if (!decide("workspace", "admit", {
            text: textSize(input), session: typeof sessionId === "string" ? sessionId.length : null,
        }))
            fail("INVALID");
        const scope = { ownerId, sessionId };
        const configured = trusted?.settings ?? (await configure(scope));
        if (!configured?.execution?.backend)
            fail("DENIED");
        const { settings, nativeResume } = await bindRuntime(configured, sessionId, trusted);
        if (nativeResume && store.scopedNativeResume !== true)
            fail("UNSUPPORTED");
        const runId = randomUUID();
        const admission = await store.begin({
            ...scope,
            runId,
            executionId: randomUUID(),
            epoch: "1",
            clientRequestId,
            input,
            ...(store.perLeaseExpiry === true && { leaseMs }),
            ...(nativeResume && { nativeResume }),
            ...(trusted
                ? {
                    actorId: trusted.actorId,
                    questionId: trusted.submission.receipt.questionId,
                    submission: trusted.submission,
                    title: trusted.text,
                }
                : {}),
            events: [
                entry(runId, "run.started", { engine: settings.execution.backend }),
                entry(runId, "message.completed", {
                    messageId: randomUUID(),
                    role: "user",
                    text: trusted?.text ?? input,
                }),
            ],
        });
        if (admission.created) {
            const t = {
                lease: admission.lease,
                admission: settings.clientOptions?.runtimePool ? new AbortController() : null,
                controls: new Map(),
                offers: new Map(),
                stopping: closed,
            };
            tasks.set(runId, t);
            t.done = execute(t, input, admission.nativeSessionId, settings)
                .catch(onError)
                .finally(() => tasks.delete(runId));
        }
        return { runId: admission.lease.runId, status: admission.status, created: admission.created };
    }
    function admit(scope, request, trusted) {
        const job = open(scope, request, trusted);
        starting.add(job);
        return job.finally(() => starting.delete(job));
    }
    async function control(scope, runId, inject = false) {
        const task = local(scope, runId);
        if (inject && typeof task.client?.injectPrompt !== "function")
            fail("UNSUPPORTED");
        if (!(await store.heartbeat(task.lease)))
            fail("STALE_LEASE");
        return task;
    }
    async function history(scope, options) {
        const { events, cursor, active, latest } = await store.history(scope, options);
        return {
            events: events.map((e) => envelope(scope.sessionId, e.runId, e.sequence, e)),
            cursor,
            nextCursor: String(cursor),
            hasMore: cursor < latest,
            active: active ? { runId: active.runId } : null,
        };
    }
    return {
        drain() {
            draining = true;
            return { active: tasks.size, starting: starting.size };
        },
        [workspaceAccess]: {
            supervisor,
            store,
            configure,
            get draining() {
                return draining || closed;
            },
            running() {
                // Cancel requests must be delivered even while a pool slot is pending.
                return [...tasks.values()]
                    .filter((t) => (t.started || t.admission) && !t.settled)
                    .map((t) => t.lease);
            },
            local,
            stop,
            admit,
        },
        async sessions(ownerId) {
            return (await store.sessions(ownerId)).map(({ sessionId, title, cursor, active }) => ({
                sessionId,
                title,
                cursor,
                active: active ? { runId: active.runId } : null,
            }));
        },
        history,
        async *pages(scope, { after = 0, signal, interval = 250 } = {}) {
            while (!closed && !signal?.aborted) {
                const page = await history(scope, { after });
                if (page.events.length) {
                    after = page.cursor;
                    yield page;
                }
                if (!page.hasMore) {
                    try {
                        await wait(interval, undefined, { signal });
                    }
                    catch (err) {
                        if (!signal?.aborted)
                            throw err;
                    }
                }
            }
        },
        start: (scope, request) => admit(scope, request),
        async injectPrompt(scope, { runId, input, clientRequestId = randomUUID() }) {
            const task = await control(scope, runId, true);
            return task.client.injectPrompt(input, clientRequestId);
        },
        async cancel(scope, runId) {
            await stop(await control(scope, runId));
            return { requested: true };
        },
        async resolve(scope, request) {
            return resolveDecision(await control(scope, request.runId), request);
        },
        close() {
            closed = true;
            return (closing ??= (async () => {
                await heartbeat.close()?.catch(() => { }); // timer reports failures via onError
                await Promise.allSettled([...starting]);
                const active = [...tasks.values()];
                await Promise.all(active.map((t) => stop(t).catch(onError)));
                await Promise.all(active.map((t) => t.done));
            })());
        },
    };
}
//# sourceMappingURL=core.mjs.map
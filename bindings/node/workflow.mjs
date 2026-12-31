import { wire } from "./runtime-connection.mjs";
import { identifier, plan } from "./workflow-plan.mjs";
const outcome = value => wire().workflow.outcomes.includes(value);
/** The Rust execution owns transitions and proposals. JS supplies a durable
 * compare-and-swap callback, clocks, opaque receipts and cancellable I/O. */
export function createWorkflow(options) {
    const { api, statuses, rows, refs, names, initial, snapshot, controlled } = plan(options);
    const { run, save, reconcile, cancelTimeoutMs = 30_000, deadlineMs } = options;
    const active = new Set();
    let committed = initial, wake, timer;
    function abort() {
        for (const ctrl of active)
            ctrl.abort();
        wake?.();
    }
    function cancel() {
        if (api.wf_cancel())
            abort();
    }
    function armDeadline() {
        if (deadlineMs === undefined || api.wf_cancelled())
            return;
        const now = Date.now();
        if (api.wf_expire(now))
            abort();
        else if (deadlineMs > now)
            timer = setTimeout(armDeadline, Math.min(deadlineMs - now, 2_147_483_647));
    }
    async function launch(i, callback) {
        const step = rows[i], ctrl = new AbortController();
        const { signal } = ctrl;
        active.add(ctrl);
        let timeout, status = "unconfirmed";
        const expired = Promise.withResolvers();
        const onAbort = () => { timeout = setTimeout(expired.resolve, cancelTimeoutMs); };
        signal.addEventListener("abort", onAbort, { once: true });
        try {
            const job = callback({
                id: step.id, operationId: step.operationId, signal,
                ...(controlled && { sourceId: step.sourceId, iteration: step.iteration }),
                dependencies: step.dependsOn.map(id => {
                    const j = names.get(id);
                    return { id, operationId: rows[j].operationId, resultRef: refs[j],
                        ...(controlled && { status: statuses[api.wf_state(j)] }) };
                }),
            });
            const receipt = await Promise.race([job, expired.promise]);
            const result = receipt?.status, ref = receipt?.resultRef;
            if (outcome(result) && (ref === undefined || result === "succeeded")) {
                if (ref !== undefined)
                    refs[i] = identifier(ref);
                status = result;
            }
        }
        catch {
            // Callback exceptions and malformed receipts cannot disprove a write.
        }
        finally {
            clearTimeout(timeout);
            signal.removeEventListener("abort", onAbort);
            active.delete(ctrl);
            if (api.wf_settle(i, statuses.indexOf(status)))
                wake?.();
        }
    }
    async function pump() {
        armDeadline();
        try {
            for (;;) {
                const action = api.wf_advance(Date.now());
                if (action >= 0)
                    void launch(action % 512, action < 512 ? run : reconcile);
                else if (action === -1) {
                    const next = snapshot();
                    const saved = await save(next, committed.revision);
                    const accepted = controlled ? saved === true || saved === undefined : saved !== false;
                    if (!api.wf_commit(committed.revision, accepted))
                        throw Error("Workflow snapshot conflict");
                    committed = next;
                }
                else if (action === -2) {
                    await new Promise(resolve => { wake = resolve; });
                    wake = undefined;
                }
                else if (action === -3)
                    return committed;
                else if (action === -4)
                    abort();
                else
                    throw new RangeError("Workflow revision exhausted");
            }
        }
        finally {
            clearTimeout(timer);
            abort();
        }
    }
    const completion = Promise.resolve().then(pump);
    completion.catch(() => { });
    return { completion, cancel, snapshot: () => committed };
}
/** Own a fresh client until the worker confirms its terminal state and exits. */
export async function runWorkflowWorker(signal, client, execution) {
    let closing;
    const close = () => {
        closing ??= Promise.resolve().then(() => client.close());
        closing.catch(() => { });
    };
    signal.addEventListener("abort", close, { once: true });
    let status = "unconfirmed";
    try {
        if (signal.aborted)
            status = "cancelled";
        else {
            await client.start(execution);
            const event = await client.completion;
            if (event.type === "run.closed" && wire().workflow.lease.every(key => event[key] === execution[key]) &&
                event.data.cleanup === "confirmed" && outcome(event.data.outcome))
                status = event.data.outcome;
        }
    }
    catch {
        // Includes lost start responses and interrupted executions.
    }
    finally {
        signal.removeEventListener("abort", close);
        close();
        try {
            await closing;
        }
        catch {
            status = "unconfirmed";
        }
    }
    return { status };
}
//# sourceMappingURL=workflow.mjs.map
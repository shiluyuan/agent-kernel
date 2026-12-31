// This capability is only shared with the server-side Host, never a wire method.
export const workspaceAccess = Symbol("AgentHostWorkspace");
// The timer, explicit flush and shutdown all join the same pending work.
export function periodic(job, ms, onError) {
    let pending, closed = false;
    function flush() {
        if (closed)
            return Promise.resolve();
        return pending ??= Promise.resolve().then(job).finally(() => { pending = undefined; });
    }
    const timer = setInterval(() => {
        if (!pending)
            flush().catch(onError);
    }, ms);
    timer.unref();
    function close() {
        closed = true;
        clearInterval(timer);
        return pending;
    }
    return { flush, close };
}
//# sourceMappingURL=workspace-access.mjs.map
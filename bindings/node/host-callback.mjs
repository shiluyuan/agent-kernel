import { addAbortListener } from "node:events";
// Do not enter a queued callback after revocation. Promise.race also observes
// a rejection that arrives after cancellation, even if the callback ignores it.
export async function interruptible(signal, invoke, reason = () => signal.reason) {
    if (!signal)
        return invoke();
    if (signal.aborted)
        throw reason();
    const cancelled = Promise.withResolvers();
    const listener = addAbortListener(signal, () => cancelled.reject(reason()));
    try {
        const pending = Promise.resolve().then(() => {
            if (signal.aborted)
                throw reason();
            return invoke();
        });
        const value = await Promise.race([pending, cancelled.promise]);
        if (signal.aborted)
            throw reason();
        return value;
    }
    finally {
        listener[Symbol.dispose]();
    }
}
//# sourceMappingURL=host-callback.mjs.map
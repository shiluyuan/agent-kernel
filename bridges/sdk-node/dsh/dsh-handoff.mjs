// The DSH SDK holds a session writer until its harness exits. Negotiate an
// orderly handoff *before* opening the native history. Never modify a DSH
// lock, expire a live owner, retry a prompt, or send a signal to a peer PID.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { tryLockExclusive } from "@deepseek-ai/node-addon-system/flock";
import { HandoffInterrupted } from "../bridge-channel.mjs";
export { HandoffInterrupted };
const flags = constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW;
const contention = (e) => e instanceof Error && ["EAGAIN", "EWOULDBLOCK"].includes(e.code ?? "");
async function clear(path) {
    try {
        await unlink(path);
    }
    catch (e) {
        if (!(e instanceof Error) || e.code !== "ENOENT")
            throw e;
    }
}
export async function createHandoff(home, retire) {
    // All owners must use the same persistent home with working POSIX locks.
    // Stable lock inodes are left in place. Only notifications are transient.
    const dir = join(home, ".agent-kernel", "dsh-v1");
    const requests = join(dir, "requests");
    await mkdir(requests, { recursive: true, mode: 0o700 });
    const held = new Map();
    const stopped = new AbortController();
    let scanning = false, timer;
    function drain() {
        clearInterval(timer);
        if (!stopped.signal.aborted) {
            stopped.abort();
            void Promise.resolve(retire?.()).catch(() => { });
        }
    }
    async function poll() {
        if (scanning || !held.size)
            return;
        scanning = true;
        try {
            // Poll one small directory per worker, never scan session history.
            for (const key of await readdir(requests)) {
                if (held.has(key)) {
                    drain();
                    break;
                }
            }
        }
        catch {
            drain();
        }
        finally {
            scanning = false;
        }
    }
    return {
        async acquire(id, signal) {
            const key = createHash("sha256").update(id).digest("hex");
            if (held.has(key))
                return;
            const request = join(requests, key);
            const abort = AbortSignal.any([
                stopped.signal,
                AbortSignal.timeout(15000),
                ...(signal ? [signal] : []),
            ]);
            const file = await open(join(dir, key), flags, 0o600);
            let notified = false;
            try {
                for (;;) {
                    abort.throwIfAborted();
                    try {
                        await tryLockExclusive(file.fd);
                        break;
                    }
                    catch (e) {
                        if (!contention(e))
                            throw e;
                    }
                    // Reassert periodically in case an earlier requester cancelled.
                    const marker = await open(request, flags, 0o600);
                    notified = true;
                    await marker.close();
                    await sleep(100, undefined, { signal: abort });
                }
                // A dead requester may have left a notification. A notification alone
                // does not grant ownership. Only a successful flock and SDK resume do.
                await clear(request);
                abort.throwIfAborted();
                held.set(key, file);
                if (retire && !timer) {
                    timer = setInterval(poll, 250);
                    timer.unref();
                }
            }
            catch (e) {
                await file.close();
                if (notified)
                    await clear(request);
                if (abort.aborted)
                    throw new HandoffInterrupted("DSH handoff interrupted");
                throw e;
            }
        },
        async close() {
            clearInterval(timer);
            stopped.abort();
            await Promise.all([...held.values()].map((file) => file.close()));
            held.clear();
        },
    };
}

import { Buffer } from "node:buffer";
// Same limit for a newline-delimited frame in either direction, excluding LF.
export const FRAME_LIMIT = 2 * 1024 * 1024;
// Serialize at submission, even when a previous write is still pending. The
// caller may mutate the original object immediately after issuing a request.
export function frameTransport({ input, read, channel, onStart, reportAdmission }) {
    const prefix = channel === undefined ? "" : `{"channel":${JSON.stringify(channel)},"frame":`;
    function send(frame, encoded) {
        return new Promise((resolve, reject) => {
            // Tool replies are already encoded and checked by dispatchHostTool.
            // Only that private path may supply a pre-encoded JSON line.
            let line = encoded;
            if (line === undefined) {
                const envelope = prefix ? { channel, frame } : frame;
                if (prefix && reportAdmission && frame.method === "kernel.initialize")
                    envelope.reportAdmission = true;
                line = JSON.stringify(envelope);
            }
            else if (prefix)
                line = prefix + line + "}";
            if (Buffer.byteLength(line) > FRAME_LIMIT)
                throw Error(prefix ? "Runtime envelope too large" : "Worker frame too large");
            if (frame?.method === "run.start")
                onStart?.();
            input.write(line + "\n", (e) => (e ? reject(e) : resolve()));
        });
    }
    return {
        read,
        write: (frame) => send(frame),
        writeLine: (line) => send(undefined, line),
        end: () => input.end(),
    };
}
export function stdioFrames(child) {
    return frameTransport({
        input: child.stdin,
        read: (receive) => readWorkerFrames(child.stdout, receive),
    });
}
export async function readWorkerFrames(stream, receive) {
    let parts = [];
    let size = 0;
    for await (const bytes of stream) {
        let from = 0;
        while (from < bytes.length) {
            const at = bytes.indexOf(10, from);
            const part = bytes.subarray(from, at < 0 ? bytes.length : at);
            size += part.length;
            if (size > FRAME_LIMIT)
                throw Error("Worker frame too large");
            if (at < 0) {
                parts.push(part);
                break;
            }
            // Decode only a complete frame. A UTF-8 code point can span two reads.
            const line = parts.length ? Buffer.concat([...parts, part], size) : part;
            receive(JSON.parse(line.toString("utf8")));
            parts = [];
            size = 0;
            from = at + 1;
        }
    }
    if (size)
        throw Error("Kernel exited before shutdown completed");
}
//# sourceMappingURL=worker-frames.mjs.map
import { digest, fail, id, json, key, scope } from "./storage/store-values.mjs";
import { decide } from "./rust-policy.mjs";
// File contents and credentials never enter a decision.
export function deliveryPlan(op, facts) {
    const plan = decide("delivery", op, facts);
    if (plan.error)
        fail(plan.error);
    return plan;
}
export function coordinates(ref) {
    if (!ref || typeof ref !== "object" || Array.isArray(ref))
        fail();
    return { resourceId: id(ref.resourceId), version: id(ref.version) };
}
export async function lookupRun(q, target, runId) {
    const rows = await q.all("results.lookup", ...scope(target), id(runId, true));
    if (rows.length !== 1)
        fail("NOT_FOUND");
    return rows[0];
}
export async function grouped(q, query, tokens, map = row => row) {
    const groups = new Map(tokens.map(token => [token, []]));
    if (tokens.length)
        for (const { lease_key, ...row } of await q.all(query, ...tokens))
            groups.get(lease_key).push(map(row));
    return groups;
}
export async function readFile(q, token, ref, { shareable = false, includeBody = false } = {}) {
    const { resourceId, version } = coordinates(ref);
    const { body, ...file } = await q.required("results.file", +includeBody, token, resourceId, version, +shareable);
    if (includeBody)
        file.content = JSON.parse(body);
    return file;
}
export function encodeFile(file) {
    const ref = coordinates(file);
    const { name, mediaType, content } = file;
    deliveryPlan("file", [
        name === "." || name === "..",
        /[\x00-\x1f\x7f/\\]/.test(id(name)),
        /^[\w.+-]+\/[\w.+-]+$/.test(id(mediaType)),
    ]);
    const body = json(content);
    const bytes = Buffer.byteLength(typeof content === "string" ? content : body);
    return { ...ref, name, mediaType, body, bytes };
}
// An immutable replay must match even the shareability policy. Compare the
// canonical bytes in the transaction without fetching a second copy into JS.
export async function saveFile(q, token, file, shareable = true) {
    const { resourceId, version, name, mediaType, body } = file;
    const size = Buffer.byteLength(body), bytes = file.bytes ?? size;
    deliveryPlan("archive", size);
    const fields = [token, resourceId, version, name, mediaType];
    const saved = await q.one("results.save", ...fields, bytes, +shareable, body);
    if (!saved && !(await q.one("results.matches", ...fields, +shareable, body)))
        fail("CONFLICT");
    return { resourceId, version, name, mediaType, bytes };
}
export function unavailable(status) {
    return { status, output: { availability: "unavailable" } };
}
export function toolPayload(result, body, archive) {
    const facts = [Buffer.byteLength(body), result.status === "succeeded", !!archive];
    switch (decide("recovery", "payload", facts)) {
        case "archive": return { large: true, body };
        case "inline": return { result, body };
        default: {
            const fallback = unavailable(result.status);
            return { result: fallback, body: json(fallback) };
        }
    }
}
// The only archive writer is the locked receipt transition, after validation.
export async function saveToolOutput(q, lease, operationId, body) {
    const status = "succeeded";
    // A content failure cannot discard a verified outcome. Keep the outer
    // receipt transaction authoritative and never suppress a rollback error.
    await q.run("results.begin");
    let result;
    try {
        const token = key(lease);
        const { resourceId, version, bytes } = await saveFile(q, token, {
            resourceId: "tool-" + digest([token, operationId]),
            version: "1",
            name: "result.json",
            mediaType: "application/json",
            body,
        }, false);
        const contentRef = { runId: lease.runId, resourceId, version };
        result = { status, output: { availability: "stored", contentRef, bytes } };
    }
    catch {
        await q.run("results.rollback");
        result = unavailable(status);
    }
    await q.run("results.release");
    return result;
}
//# sourceMappingURL=results-data.mjs.map
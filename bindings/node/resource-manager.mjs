import { controller } from "./runtime-connection.mjs";
import { hashCanonical } from "./canonical-json.mjs";
import { randomUUID } from "node:crypto";
import { assemble } from "./runtime-profile.mjs";
const secretPattern = /(?:api[_-]?key|authorization|credential|password|secret|token|sk-[a-z0-9])/i;
// Snapshot refs are logical IDs even when the SDK runs on another OS.
export function logicalRef(ref, label, restricted = secretPattern) {
    if (ref !== ref.trim() || !ref.isWellFormed() ||
        /^[\\/~]|^[a-z]:[\\/]|^(?:file|https?):\/\//i.test(ref) ||
        ref.split(/[\\/]/).some(part => part === ".." || part === ".") ||
        /[\u0000-\u001f]/.test(ref) || restricted.test(ref))
        throw new TypeError(label + " must be a non-secret logical identifier");
    return ref;
}
export function checkResourceRefs(resources) {
    for (const { ref } of resources)
        logicalRef(ref, "Session resource ref");
    return resources;
}
function normalizeResources(resources, { bundle = false } = {}) {
    return checkResourceRefs(assemble("resources", resources, bundle));
}
function normalizeResource(resource, options) {
    return normalizeResources([resource], options)[0];
}
function snapshot(revision, resources) {
    const hash = hashCanonical({ revision, resources });
    return Object.freeze({
        kind: "agent-kernel.session-resource-snapshot",
        version: 1,
        revision,
        hash,
        resources,
    });
}
/**
 * Owns immutable resource snapshots for sessions. Updating defaults never
 * mutates an already opened session. Resource refs remain logical IDs and are
 * resolved to host paths by the trusted product adapter.
 */
export function createSessionResourceManager({ resources = [] } = {}) {
    const step = controller("manager", "resources.", Error);
    let defaults = normalizeResources(resources);
    step("init", defaults.length);
    const snapshots = new Map(), salt = randomUUID();
    const key = id => typeof id === "string" && id.length <= 512 && id.trim()
        ? hashCanonical([salt, id]) : null;
    return Object.freeze({
        openSession(sessionId, selected) {
            const id = key(sessionId);
            step("available", id);
            const resources = selected === undefined ? defaults : normalizeResources(selected);
            const value = snapshot(step("open", id), resources);
            snapshots.set(id, value);
            return value;
        },
        getSession(sessionId) {
            const id = key(sessionId);
            return step("get", id) ? snapshots.get(id) : null;
        },
        closeSession(sessionId) {
            const id = key(sessionId);
            return step("remove", id) && snapshots.delete(id);
        },
        update(input, { expectedRevision, applyOnNextSession = true } = {}) {
            const expected = expectedRevision === undefined ? null :
                Number.isSafeInteger(expectedRevision) ? expectedRevision : false;
            const checked = step("check", [expected, typeof applyOnNextSession === "boolean" ? applyOnNextSession : null]);
            const resources = normalizeResources(input);
            const revision = step("update", [checked, applyOnNextSession, resources.length]);
            if (applyOnNextSession)
                defaults = resources;
            return Object.freeze({ revision, applyOnNextSession, snapshot: snapshot(revision, resources) });
        },
        stats: () => Object.freeze(step("stats")),
        close() {
            step("close");
            snapshots.clear();
        },
    });
}
export { normalizeResource, normalizeResources };
//# sourceMappingURL=resource-manager.mjs.map
import { checked, freezeDeep, wire } from "./runtime-connection.mjs";
import { hashCanonical } from "./canonical-json.mjs";
import { checkResourceRefs, normalizeResources } from "./resource-manager.mjs";
import { assemble, createRuntimeProfile } from "./runtime-profile.mjs";
export function validateAgentBundle(bundle) {
    const normalized = assemble("bundle", bundle);
    checkResourceRefs(normalized.resources);
    return normalized;
}
export function hashAgentBundle(bundle) {
    return hashCanonical(validateAgentBundle(bundle));
}
export function exportAgentBundle(bundle, { pretty = true } = {}) {
    return JSON.stringify(validateAgentBundle(bundle), null, pretty ? 2 : 0) + "\n";
}
/** Offline inventory hints only. Use client.preview(spec) for worker admission. */
export function previewAgentBundle(input, options = {}) {
    try {
        const bundle = validateAgentBundle(input);
        const { resources, profile: { backend, requiredCapabilities }, capabilities: { tools, skills, extensions } } = bundle;
        const selectedTools = tools.map(tool => tool.name);
        const labels = [[backend], requiredCapabilities, selectedTools, skills, extensions];
        const { availableResources } = options;
        const grants = availableResources === undefined ? null : normalizeResources(availableResources, { bundle: true });
        const access = grants && resources.map(({ kind, ref, access, revision }) => {
            const grant = grants.find(r => r.kind === kind && r.ref === ref);
            const writable = grant ? grant.access === "read_write" : null;
            return [access === "read_write", writable, revision === undefined || grant?.revision === revision];
        });
        const available = wire().inventory.map((key, index) => {
            const items = options[key];
            if (!Array.isArray(items))
                return items === undefined ? null : false;
            const set = new Set(items);
            return labels[index].map(id => set.has(id));
        });
        labels.push(resources.map(r => r.kind + ":" + r.ref));
        const errors = checked("inventory", [access, available]).map(([group, i, code]) => code + ":" + labels[group][i]);
        return freezeDeep({
            valid: !errors.length, errors, resources, backend, selectedTools,
            selectedSkills: skills, selectedExtensions: extensions,
            bundleHash: hashCanonical(bundle), bundleId: bundle.id, bundleVersion: bundle.version,
        });
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return freezeDeep({ valid: false, bundleHash: undefined, errors: [message] });
    }
}
export function resolveAgentBundle(input, { ownerId, sessionId, actorId, revision } = {}) {
    const bundle = validateAgentBundle(input);
    const { resources, permissions, events, triggers } = bundle;
    const profile = createRuntimeProfile({ ownerId, sessionId, actorId, revision, ...bundle.profile, ...bundle.capabilities });
    return Object.freeze({ bundle, bundleHash: hashCanonical(bundle), profile, resources, permissions, events, triggers });
}
//# sourceMappingURL=agent-bundle.mjs.map
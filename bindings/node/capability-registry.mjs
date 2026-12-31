import { freezeDeep as freeze } from "./runtime-connection.mjs";
import { decide } from "./rust-policy.mjs";
/** Build a product-neutral inventory without launching a process or tool. */
export function createCapabilityRegistry(client) {
    if (!client || typeof client.catalog !== "function")
        throw new TypeError("A Kernel client with catalog() is required");
    return Object.freeze({
        async inventory({ policyRef, workspaceRef, backend, agentRef, botRef, includePrompts = false }) {
            const catalog = await client.catalog(policyRef, workspaceRef);
            let extensions;
            if (backend !== undefined) {
                if (typeof client.listExtensions !== "function")
                    throw new TypeError("Kernel client does not support extension inventory");
                extensions = await client.listExtensions({
                    policyRef,
                    workspaceRef,
                    backend,
                    ...(agentRef === undefined ? {} : { agentRef }),
                    ...(botRef === undefined ? {} : { botRef }),
                    includePrompts,
                });
            }
            return freeze({
                catalogVersion: catalog.catalogVersion ?? 1,
                extensionRevision: extensions?.revision,
                runtimes: catalog.backends ?? [],
                harnesses: catalog.harnesses ?? [...new Map((catalog.backends ?? [])
                        .filter(entry => entry.harness?.harnessId)
                        .map(entry => [entry.harness.harnessId, entry.harness])).values()],
                tools: catalog.tools ?? [],
                mcpServers: catalog.mcpServers ?? [],
                skills: catalog.skills ?? [],
                extensions: extensions?.items ?? [],
                ...(extensions?.botDefaults === undefined ? {} : { botDefaults: extensions.botDefaults }),
            });
        },
        async check({ policyRef, workspaceRef, backend, agentRef, botRef, requiredCapabilities = [], tools = [], skills = [], extensions = [], }) {
            const inventory = await this.inventory({ policyRef, workspaceRef, backend, agentRef, botRef });
            // Keep all names, schema objects and extension definitions local.
            // Rust sees only opaque integer identities and availability facts.
            const ids = new Map();
            function key(value) {
                if (!ids.has(value))
                    ids.set(value, ids.size);
                return ids.get(value);
            }
            const groups = [requiredCapabilities, tools, skills, extensions];
            const problems = decide("capabilities", "registry", {
                runtime: [key(backend), key(agentRef)],
                runtimes: inventory.runtimes.map((entry) => [
                    key(entry.backend), key(entry.agentRef), entry.available === true,
                    Array.from(entry.capabilities ?? [], key),
                ]),
                tools: inventory.tools.map((entry) => [key(entry.name), key(entry.requiredCapability)]),
                skills: inventory.skills.map((entry) => key(entry.name)),
                extensions: inventory.extensions.map((entry) => [key(entry.id), entry.available === true]),
                skills_capability: key("skills"),
                requested: groups.map((names) => Array.from(names, key)),
            });
            const errors = problems.map(([code, group, position]) => code === "runtime_unavailable" ? code : `${code}:${groups[group][position]}`);
            return freeze({ ok: errors.length === 0, errors, inventory });
        },
    });
}
//# sourceMappingURL=capability-registry.mjs.map
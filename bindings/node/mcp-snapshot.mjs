import { logicalRef as checkRef } from "./resource-manager.mjs";
import { hashCanonical } from "./canonical-json.mjs";
import { isRecord, plainRecord, freezeDeep, wire } from "./runtime-connection.mjs";
import { assemble } from "./runtime-profile.mjs";
const rules = () => wire().mcp.snapshot;
const sensitiveValue = /(?:https?:\/\/|file:\/\/|(?:^|[^a-z])sk-[a-z0-9])/i;
function text(value, field, max) {
    if (typeof value !== "string" ||
        !value.trim() ||
        value.length > max ||
        /[\u0000-\u001f]/.test(value) ||
        sensitiveValue.test(value))
        throw new TypeError(`Invalid MCP snapshot ${field}`);
    return value.trim();
}
function safeValue(value, seen = new Set()) {
    const { depth, items, textUnits, keyUnits, restricted } = rules();
    if (seen.size >= depth)
        throw new TypeError("MCP snapshot schema too deep");
    if (value === null || typeof value === "boolean" || typeof value === "number") {
        if (typeof value === "number" && !Number.isFinite(value))
            throw new TypeError("MCP snapshot values must be finite");
        return value;
    }
    if (typeof value === "string") {
        if (value.length > textUnits || /[\u0000-\u001f]/.test(value) || sensitiveValue.test(value))
            throw new TypeError("MCP snapshot contains a restricted value");
        return value;
    }
    if (!value || typeof value !== "object" || seen.has(value))
        throw new TypeError("MCP snapshot values must be acyclic JSON");
    seen.add(value);
    // Tool schemas are plain JSON. Never run getters or user-defined iterators.
    const child = key => safeValue(Object.getOwnPropertyDescriptor(value, key)?.value, seen);
    let result;
    if (Array.isArray(value)) {
        const { length } = value;
        if (!Number.isSafeInteger(length) || length < 0 || length > items)
            throw TypeError("MCP snapshot array is too large");
        result = Array.from({ length }, (_, i) => child(i));
    }
    else {
        if (!plainRecord(value))
            throw TypeError("MCP snapshot values must be plain JSON");
        result = {};
        for (const key of Object.keys(value)) {
            if (key.length > keyUnits || key === "__proto__" || restricted.includes(key.toLowerCase()))
                throw TypeError(`MCP snapshot field ${key} is restricted`);
            result[key] = child(key);
        }
    }
    seen.delete(value);
    return result;
}
/**
 * Creates a browser-safe, immutable MCP capability snapshot. It contains
 * only logical server IDs and tool schemas. The trusted adapter owns endpoint,
 * headers, process commands and credentials, and this value has no execution API.
 */
export function createMcpCapabilitySnapshot(input = {}) {
    const { policyRef, workspaceRef, revision = 0, servers = [], tools = [], permissions } = input;
    // Keep schemas private. Only a local index crosses the assembly boundary.
    const schemas = [];
    function local(value, field, max, reference) {
        if (field === "schema") {
            const schema = safeValue(value);
            if (!isRecord(schema))
                throw new TypeError("MCP tool inputSchema must be an object");
            return schemas.push(schema) - 1;
        }
        const normalized = text(value, field, max);
        if (reference)
            return checkRef(normalized, "MCP snapshot " + field, sensitiveValue);
        return field === "server transport" ? normalized.toLowerCase() : normalized;
    }
    const inventory = assemble("mcp", {
        policyRef, workspaceRef, revision, servers, tools, permissions,
    }, false, local);
    if (inventory.rejection)
        throw new TypeError(inventory.rejection + " " + inventory.argument);
    const snapshot = {
        ...inventory,
        servers: inventory.servers.toSorted((a, b) => a.id.localeCompare(b.id)),
        tools: inventory.tools.map(tool => ({
            ...tool, inputSchema: tool.inputSchema === null ? { type: "object" } : schemas[tool.inputSchema],
        })).sort((a, b) => a.name.localeCompare(b.name)),
    };
    const hash = hashCanonical(snapshot);
    return freezeDeep({ ...snapshot, hash });
}
export function hashMcpCapabilitySnapshot(snapshot) {
    return validateMcpCapabilitySnapshot(snapshot).hash;
}
export function validateMcpCapabilitySnapshot(snapshot) {
    const { kind, version, keys } = rules();
    if (!isRecord(snapshot) || snapshot.kind !== kind || snapshot.version !== version ||
        typeof snapshot.hash !== "string" || !/^[a-f0-9]{64}$/.test(snapshot.hash))
        throw TypeError("Invalid MCP capability snapshot");
    for (const key of Object.keys(snapshot))
        if (!keys.includes(key))
            throw TypeError("Unknown MCP snapshot field " + key);
    const { hash, ...body } = snapshot;
    const rebuilt = createMcpCapabilitySnapshot(body);
    if (rebuilt.hash !== hash)
        throw new Error("mcp_snapshot_hash_mismatch");
    return rebuilt;
}
//# sourceMappingURL=mcp-snapshot.mjs.map
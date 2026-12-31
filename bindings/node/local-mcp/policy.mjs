import { plainRecord, checked, wire } from "../runtime-connection.mjs";
import { isAbsolute } from "node:path";
const identifier = value => typeof value === "string" && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u.test(value);
const validString = value => typeof value === "string" && value.isWellFormed() && !value.includes("\0");
export function localMcpInputSchema(fields) {
    const { maxFields, kinds } = wire().mcp;
    const names = plainRecord(fields) ? Object.keys(fields) : null;
    const types = checked("mcpFields", !names || names.length > maxFields ? null : names.map(name => {
        const type = fields[name];
        return identifier(name) && !Object.hasOwn(Object.prototype, name) &&
            kinds.includes(type) ? type : null;
    }));
    const properties = Object.fromEntries(names.map((name, i) => [name, types[i]]));
    return { type: "object", properties, required: names, additionalProperties: false };
}
// Only lengths and type tags leave the adapter. Copy each approved value once.
function scalar(v) {
    if (validString(v))
        return v.length;
    if (Number.isSafeInteger(v))
        return "integer";
    if (Number.isFinite(v))
        return "number";
    return typeof v === "boolean" ? "boolean" : null;
}
export function parameters(fields, { input, authorize }, optional = false) {
    const names = Object.keys(fields), params = {};
    const valid = authorize === undefined || typeof authorize === "function";
    const rows = valid && plainRecord(input) && Object.keys(input).length === names.length
        ? names.map(key => [fields[key].type, Object.hasOwn(input, key) ? scalar(params[key] = input[key]) : null])
        : null;
    const probe = checked("mcpInput", [optional, input === undefined, valid, rows]);
    return { params, authorize, probe };
}
export function prepareCall({ command, args = [], tool, fields, readOnly }, sdkDirectory, timeoutMs) {
    const path = value => validString(value) && isAbsolute(value);
    const argv = Array.isArray(args) && args.length <= wire().mcp.maxArgs ? [...args] : null;
    checked("mcpPolicy", [readOnly === true, path(command) && path(sdkDirectory), identifier(tool),
        Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : null,
        argv?.map(v => validString(v) ? v.length : null)]);
    const { properties: approved } = localMcpInputSchema(fields);
    return { command, argv, tool, approved };
}
export async function verifyExport(client, tool, fields, signal) {
    if (!client.getServerCapabilities()?.tools)
        throw Error("MCP server did not advertise tools");
    const seen = new Set();
    let cursor, entry;
    // listTools() auto-pagination can hide cycles and duplicate declarations.
    do {
        const params = cursor ? { cursor } : {};
        const page = await client.request({ method: "tools/list", params }, { signal });
        const matches = page.tools.filter(item => item.name === tool);
        cursor = page.nextCursor;
        checked("mcpPage", [matches.length + Number(!!entry), cursor !== undefined,
            typeof cursor === "string" && !!cursor && !seen.has(cursor), seen.size], Error);
        entry ??= matches[0];
        seen.add(cursor);
    } while (cursor !== undefined);
    const schema = entry.inputSchema;
    const required = schema?.required ?? [];
    checked("mcpExport", [
        entry.annotations?.readOnlyHint === true,
        entry.annotations?.destructiveHint === true,
        schema?.type === "object",
        Array.isArray(required) && required.every(name => typeof name === "string" && Object.hasOwn(fields, name)),
        Object.entries(fields).every(([key, { type }]) => Object.hasOwn(schema?.properties ?? {}, key) && schema.properties[key]?.type === type),
    ], Error);
    return entry;
}
export function dataOnly({ isError, structuredContent, content = [] }) {
    const source = checked("mcpReply", [!!isError,
        structuredContent == null ? null : plainRecord(structuredContent),
        !isError && structuredContent == null && Array.isArray(content) &&
            content.every(block => block?.type === "text" && typeof block.text === "string"),
    ], Error);
    const output = source === "text" ? content.map(block => block.text).join("\n") : structuredContent;
    let valid = true;
    const json = JSON.stringify(output, (key, value) => {
        valid &&= validString(key) && (typeof value !== "string" || validString(value))
            && (typeof value !== "number" || Number.isFinite(value));
        return value;
    });
    const result = checked("mcpResult", valid && json ? Buffer.byteLength(json) : null, Error);
    return { ...result, output: JSON.parse(json) };
}
//# sourceMappingURL=policy.mjs.map
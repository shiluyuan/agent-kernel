import { plainRecord, checked, wire } from "../runtime-connection.mjs";
import { policy } from "../rust-policy.mjs";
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
  if (validString(v)) return v.length;
  if (Number.isSafeInteger(v)) return "integer";
  if (Number.isFinite(v)) return "number";
  return typeof v === "boolean" ? "boolean" : null;
}

export function parameters(fields, input) {
  const names = Object.keys(fields), params = {};
  checked("mcpInput", plainRecord(input) && Object.keys(input).length === names.length
    ? names.map(key => [fields[key].type, Object.hasOwn(input, key) ? scalar(params[key] = input[key]) : null])
    : null);
  return params;
}

export function prepareCall({ command, args = [], tool, fields, readOnly },
  { sdkDirectory, input, timeoutMs, authorize }) {
  const path = value => validString(value) && isAbsolute(value);
  const argv = Array.isArray(args) && args.length <= wire().mcp.maxArgs ? [...args] : null;
  checked("mcpPolicy", [readOnly === true, path(command) && path(sdkDirectory), identifier(tool),
    Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : null,
    authorize === undefined || typeof authorize === "function", argv?.map(v => validString(v) ? v.length : null)]);
  const { properties: approved } = localMcpInputSchema(fields);
  return { command, argv, tool, approved, params: input === undefined ? undefined : parameters(approved, input) };
}

export async function verifyExport(client, tool, fields, signal) {
  if (!client.getServerCapabilities()?.tools)
    throw Error("MCP server did not advertise tools");
  const seen = new Set();
  let cursor, entry;
  do {
    // listTools() auto-paginates and may silently truncate a cursor cycle.
    // Read one validated page at a time to enforce our own limit and reject
    // ambiguous declarations, even if the first match was read-only.
    const page = await client.request(
      { method: "tools/list", params: cursor ? { cursor } : {} },
      { signal },
    );
    const matches = page.tools.filter(item => item.name === tool);
    cursor = page.nextCursor;
    checked("mcpPage", [matches.length + Number(!!entry), cursor !== undefined,
      !!cursor && !seen.has(cursor), seen.size], Error);
    entry ??= matches[0];
    if (cursor === undefined) break;
    seen.add(cursor);
  } while (true);
  const schema = entry.inputSchema;
  const required = schema?.required ?? [];
  if (!policy().mcp_readonly(
    entry.annotations?.readOnlyHint === true,
    entry.annotations?.destructiveHint === true,
    schema?.type === "object",
    Array.isArray(required) && required.every(name => typeof name === "string" && Object.hasOwn(fields, name)),
    Object.entries(fields).every(([key, { type }]) =>
      Object.hasOwn(schema?.properties ?? {}, key) && schema.properties[key]?.type === type),
  ))
    throw Error("MCP export does not match the read-only policy");
  return entry;
}

export function dataOnly(result) {
  if (result.isError) throw Error("MCP call failed");
  const content = result.content ?? [];
  if (
    !result.structuredContent &&
    content.some((block) => block.type !== "text")
  )
    throw Error("Unsupported MCP result");
  const output =
    result.structuredContent ?? content.map((block) => block.text).join("\n");
  const json = JSON.stringify(output, (key, value) => {
    if (
      !validString(key) ||
      (typeof value === "string" && !validString(value)) ||
      (typeof value === "number" && !Number.isFinite(value))
    )
      throw Error("Invalid MCP result");
    return value;
  });
  if (Buffer.byteLength(json) > wire().mcp.maxResult) throw Error("MCP result too large");
  return { status: "succeeded", output };
}

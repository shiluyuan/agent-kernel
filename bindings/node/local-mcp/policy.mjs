import { policy } from "../rust-policy.mjs";
import { isAbsolute } from "node:path";

const identifier = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/u;
const scalars = new Set(["string", "boolean", "number", "integer"]);
function record(value) {
  return (
    value !== null &&
    typeof value === "object" &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
  );
}

export function localMcpInputSchema(fields) {
  if (!record(fields) || Object.keys(fields).length > 16)
    throw TypeError("Invalid MCP fields");
  const properties = {};
  for (const [name, type] of Object.entries(fields)) {
    if (
      !identifier.test(name) ||
      Object.hasOwn(Object.prototype, name) ||
      !scalars.has(type)
    )
      throw TypeError("Invalid MCP field");
    properties[name] = type === "string" ? { type, maxLength: 2048 } : { type };
  }
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
    additionalProperties: false,
  };
}

function validateInput(fields, input) {
  if (
    !record(input) ||
    Object.keys(input).length !== Object.keys(fields).length
  )
    throw TypeError("Invalid MCP arguments");
  const args = {};
  for (const [name, type] of Object.entries(fields)) {
    const v = input[name];
    if (
      !Object.hasOwn(input, name) ||
      !(type === "integer"
        ? Number.isSafeInteger(v)
        : type === "number"
          ? Number.isFinite(v)
          : type === "boolean"
            ? typeof v === "boolean"
            : validString(v) && v.length <= 2048)
    )
      throw TypeError("Invalid MCP arguments");
    args[name] = v;
  }
  return args;
}

function validString(value) {
  return (
    typeof value === "string" && value.isWellFormed() && !value.includes("\0")
  );
}

export function prepareCall(
  { command, args = [], tool, fields, readOnly },
  { sdkDirectory, input, timeoutMs, authorize },
) {
  if (
    readOnly !== true ||
    !validString(sdkDirectory) ||
    !isAbsolute(sdkDirectory) ||
    !validString(command) ||
    !isAbsolute(command) ||
    typeof tool !== "string" ||
    !identifier.test(tool) ||
    !Array.isArray(args) ||
    args.length > 32 ||
    (authorize !== undefined && typeof authorize !== "function") ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 60000
  )
    throw TypeError("Invalid local MCP policy");
  // Snapshot the same values we validate before any asynchronous work.
  const argv = [...args];
  if (argv.length > 32 || argv.some((a) => !validString(a) || a.length > 2048))
    throw TypeError("Invalid local MCP arguments");
  const schema = localMcpInputSchema(fields);
  const approved = Object.fromEntries(
    Object.entries(schema.properties).map(([k, v]) => [k, v.type]),
  );
  const params =
    input === undefined ? undefined : validateInput(approved, input);
  return { command, argv, tool, approved, params };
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
    for (const item of page.tools) {
      if (item.name !== tool) continue;
      if (entry) throw Error("Duplicate MCP export");
      entry = item;
    }
    cursor = page.nextCursor;
    if (cursor === undefined) break;
    if (!cursor || seen.size >= 15 || seen.has(cursor))
      throw Error("Invalid MCP page cursor");
    seen.add(cursor);
  } while (true);
  if (!entry) throw Error("Registered MCP export missing");
  const schema = entry.inputSchema;
  const required = schema?.required ?? [];
  if (!policy().mcp_readonly(
    entry.annotations?.readOnlyHint === true,
    entry.annotations?.destructiveHint === true,
    schema?.type === "object",
    Array.isArray(required) && required.every(name => typeof name === "string" && Object.hasOwn(fields, name)),
    Object.entries(fields).every(([key, type]) =>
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
  if (Buffer.byteLength(json) > 64 * 1024) throw Error("MCP result too large");
  return { status: "succeeded", output };
}

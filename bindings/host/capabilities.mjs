import { createHash } from "node:crypto";
import { decide } from "./rust-policy.mjs";

const kinds = ["runtime", "model", "skill", "tool", "mcp"];
const precedence = ["blocked", "disabled", "unavailable"];
const states = [...precedence, "ready"];

function fail(code = "INVALID_CAPABILITIES") {
  throw Object.assign(Error(code), { code });
}
function record(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) fail();
  return value;
}
function text(value) {
  if (typeof value !== "string" || !value.trim()) fail();
  return value;
}
function array(value) {
  if (!Array.isArray(value)) fail();
  return value;
}
function scopeOf(value) {
  const { botId, conversationId, mode } = record(value);
  if (mode !== "chat" && mode !== "task") fail();
  return { botId: text(botId), conversationId: text(conversationId), mode };
}
function refOf(value) {
  const { kind, id } = record(value);
  if (!kinds.includes(kind)) fail();
  return { kind, id: text(id) };
}
const key = ({ kind, id }) => JSON.stringify([kind, id]);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareRef = (a, b) => compare(a.kind, b.kind) || compare(a.id, b.id);

function issueOf(value) {
  const { state, code, message } = record(value);
  if (!precedence.includes(state)) fail();
  return { state, code: text(code), message: text(message) };
}
function blocked(code, message) {
  return { state: "blocked", code, message };
}
function normalizedIssues(issues) {
  const unique = new Map();
  for (const issue of issues) unique.set(JSON.stringify(issue), issue);
  return [...unique.values()].sort(
    (a, b) =>
      precedence.indexOf(a.state) - precedence.indexOf(b.state) ||
      compare(a.code, b.code) ||
      compare(a.message, b.message),
  );
}

// Project an explicit public record at every level. In particular, never
// spread a policy, runtime descriptor, issue payload or extension definition.
function inputOf(value) {
  const ref = refOf(value);
  const { label, description, active, issues = [], requires = [] } = value;
  const item = { ...ref, label: text(label) };
  if (description !== undefined) {
    if (typeof description !== "string") fail();
    item.description = description;
  }
  if (active !== undefined) {
    if (typeof active !== "boolean") fail();
    item.active = active;
  }
  item.issues = Array.from(array(issues), issueOf);
  const refs = new Map();
  for (const input of array(requires)) {
    const dep = refOf(input);
    refs.set(key(dep), dep);
  }
  item.requires = [...refs.values()].sort(compareRef);
  return item;
}

// Intern only (kind, id) pairs. Rust never receives scope, labels, issue
// messages, credentials or any of the source objects.
function graph(inputs) {
  const items = [], ids = new Map();
  for (const input of array(inputs)) {
    const item = inputOf(input);
    const id = key(item);
    if (ids.has(id)) fail();
    ids.set(id, items.length);
    items.push(item);
  }
  const index = (ref) => ids.get(key(ref)) ?? null;
  const nodes = items.map((item) => ({
    issues: item.issues.map((issue) => precedence.indexOf(issue.state)),
    requires: item.requires.map(index),
  }));
  return { items, nodes, index };
}

function evaluate(inputs) {
  const { items, nodes } = graph(inputs);
  const result = decide("capabilities", "evaluate", { nodes });
  for (const [i, item] of items.entries()) {
    const flags = result.flags[i];
    if (flags & 1)
      item.issues.push(blocked("DEPENDENCY_MISSING", "缺少必需的能力"));
    if (flags & 2)
      item.issues.push(blocked("DEPENDENCY_NOT_READY", "所需能力当前不可用"));
    if (flags & 4)
      item.issues.push(blocked("DEPENDENCY_CYCLE", "依赖链中存在循环"));
    item.issues = normalizedIssues(item.issues);
    item.state = states[result.states[i]];
  }
  return items;
}

export function resolveCapabilities(input) {
  const { scope: raw, version, items: inputs } = record(input);
  const scope = scopeOf(raw);
  const items = evaluate(inputs);
  // Preserve display order while hashing a canonical, locale-independent set.
  const revision = createHash("sha256")
    .update(
      JSON.stringify({
        scope,
        version: text(version),
        items: items.toSorted(compareRef),
      }),
    )
    .digest("hex");
  return { scope, revision, items };
}

function admit(report, request, explicit) {
  // Only a freshly resolved server-side report is authoritative. A revision
  // detects stale choices; it is neither a bearer credential nor a signature.
  const expected = scopeOf(record(report).scope);
  const actual = scopeOf(record(request).scope);
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    fail("CAPABILITY_SCOPE_MISMATCH");
  if (text(request.revision) !== text(report.revision))
    fail("CAPABILITY_REVISION_MISMATCH");
  const { nodes, index } = graph(report.items);
  const result = decide("capabilities", "evaluate", {
    nodes,
    selection: {
      expected: Array.from(report.items, (item) => states.indexOf(item.state)),
      selected: Array.from(array(request.selected), (value) => index(refOf(value))),
      explicit,
    },
  });
  if (result.error) fail(result.error);
  return result.selected;
}

export function requireCapabilities(report, request) {
  admit(report, request, false);
}

// Managed extensions need all dependencies explicitly selected. Return the
// catalog indices to the supervisor for its per-item authorization checks.
export function requireExtensionSelection(report, request) {
  return admit(report, request, true);
}

// Convert only the registration summaries returned by Kernel listExtensions.
// A host can substitute vetted display names after this projection.
export function extensionCapabilities(catalog) {
  const { items, botDefaults = [] } = record(catalog);
  const defaults = new Set(Array.from(array(botDefaults), text));
  const ids = new Set();
  const names = new Map();
  function toolName(value) {
    const name = text(value);
    if (!names.has(name)) names.set(name, names.size);
    return names.get(name);
  }
  const entries = [], facts = [];
  for (const value of array(items)) {
    const { id, kind, enabled, available, tools, requiredTools } =
      record(value);
    if (ids.has(text(id))) fail();
    ids.add(id);
    if (kind === "prompt") continue;
    if (
      !["skill", "tool", "mcp"].includes(kind) ||
      typeof enabled !== "boolean" ||
      typeof available !== "boolean"
    )
      fail();
    entries.push({ kind, id, label: id, active: defaults.has(id) });
    facts.push({
      enabled, available,
      provides: kind === "skill" ? [] : Array.from(array(tools), toolName),
      requires: Array.from(array(requiredTools), toolName),
    });
  }
  const providers = decide("capabilities", "extensions", facts);
  return entries.map((item, i) => {
    const [flags, refs] = providers[i];
    const issues = [];
    if (flags & 1)
      issues.push({
        state: "disabled",
        code: "EXTENSION_DISABLED",
        message: "扩展已停用",
      });
    if (flags & 2)
      issues.push({
        state: "unavailable",
        code: "EXTENSION_UNAVAILABLE",
        message: "当前引擎或策略不支持此扩展",
      });
    if (flags & 4)
      issues.push(blocked("TOOL_PROVIDER_MISSING", "未找到所需工具的提供方"));
    if (flags & 8)
      issues.push(blocked("TOOL_PROVIDER_AMBIGUOUS", "所需工具存在多个提供方"));
    item.issues = normalizedIssues(issues);
    item.requires = refs.map((index) => refOf(entries[index])).sort(compareRef);
    return item;
  });
}

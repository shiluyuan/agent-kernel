import { createHash } from "node:crypto";

const kinds = ["runtime", "model", "skill", "tool", "mcp"];
const precedence = ["blocked", "disabled", "unavailable"];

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

function evaluate(inputs) {
  const nodes = new Map();
  for (const input of array(inputs)) {
    const item = inputOf(input);
    const id = key(item);
    if (nodes.has(id)) fail();
    nodes.set(id, { item, pending: 0, dependents: [] });
  }

  // Process prerequisites before dependents, without recursion. The remaining
  // nodes either form a cycle or require a node in a cycle.
  const queue = [];
  for (const node of nodes.values()) {
    for (const ref of node.item.requires) {
      const dep = nodes.get(key(ref));
      if (!dep) {
        node.item.issues.push(blocked("DEPENDENCY_MISSING", "缺少必需的能力"));
      } else {
        node.pending++;
        dep.dependents.push(node);
      }
    }
    if (!node.pending) queue.push(node);
  }
  for (const { item, dependents } of queue) {
    for (const node of dependents) {
      if (item.issues.length)
        node.item.issues.push(
          blocked("DEPENDENCY_NOT_READY", "所需能力当前不可用"),
        );
      if (--node.pending === 0) queue.push(node);
    }
  }
  const items = [];
  for (const { item, pending } of nodes.values()) {
    if (pending)
      item.issues.push(blocked("DEPENDENCY_CYCLE", "依赖链中存在循环"));
    item.issues = normalizedIssues(item.issues);
    item.state = item.issues[0]?.state ?? "ready";
    items.push(item);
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

export function requireCapabilities(report, request) {
  // Only a freshly resolved server-side report is authoritative. A revision
  // detects stale choices; it is neither a bearer credential nor a signature.
  const expected = scopeOf(record(report).scope);
  const actual = scopeOf(record(request).scope);
  if (JSON.stringify(actual) !== JSON.stringify(expected))
    fail("CAPABILITY_SCOPE_MISMATCH");
  if (text(request.revision) !== text(report.revision))
    fail("CAPABILITY_REVISION_MISMATCH");
  const states = new Map();
  for (const [i, item] of evaluate(report.items).entries()) {
    if (item.state !== report.items[i].state) fail();
    states.set(key(item), item.state);
  }
  const seen = new Set();
  for (const value of array(request.selected)) {
    const id = key(refOf(value));
    if (seen.has(id)) fail();
    seen.add(id);
    if (!states.has(id)) fail("CAPABILITY_NOT_FOUND");
    if (states.get(id) !== "ready") fail("CAPABILITY_NOT_READY");
  }
}

// Convert only the registration summaries returned by Kernel listExtensions.
// A host can substitute vetted display names after this projection.
export function extensionCapabilities(catalog) {
  const { items, botDefaults = [] } = record(catalog);
  const defaults = new Set(Array.from(array(botDefaults), text));
  const ids = new Set();
  const providers = new Map();
  const entries = [];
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
    const item = {
      kind,
      id,
      label: id,
      active: defaults.has(id),
      issues: [],
      requires: [],
    };
    if (!enabled)
      item.issues.push({
        state: "disabled",
        code: "EXTENSION_DISABLED",
        message: "扩展已停用",
      });
    else if (!available)
      item.issues.push({
        state: "unavailable",
        code: "EXTENSION_UNAVAILABLE",
        message: "当前引擎或策略不支持此扩展",
      });
    if (kind === "tool" || kind === "mcp") {
      for (const name of new Set(Array.from(array(tools), text))) {
        providers.set(name, providers.has(name) ? null : { kind, id });
      }
    }
    entries.push({
      item,
      requiredTools: Array.from(array(requiredTools), text),
    });
  }
  return entries.map(({ item, requiredTools }) => {
    const refs = new Map();
    for (const name of requiredTools) {
      const provider = providers.get(name);
      if (provider === undefined)
        item.issues.push(
          blocked("TOOL_PROVIDER_MISSING", "未找到所需工具的提供方"),
        );
      else if (provider === null)
        item.issues.push(
          blocked("TOOL_PROVIDER_AMBIGUOUS", "所需工具存在多个提供方"),
        );
      else refs.set(key(provider), refOf(provider));
    }
    item.requires = [...refs.values()].sort(compareRef);
    item.issues = normalizedIssues(item.issues);
    return item;
  });
}

import { createHash } from "node:crypto";
import { decide } from "./rust-policy.mjs";
let contract;
const schema = () => contract ??= decide("capabilities", "schema", null);
function fail(code = "INVALID_CAPABILITIES") {
    throw Object.assign(Error(code), { code });
}
function record(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        fail();
    return value;
}
function text(value) {
    if (typeof value !== "string" || !value.trim())
        fail();
    return value;
}
function list(input, map) {
    if (!Array.isArray(input))
        fail();
    return Array.from({ length: input.length }, (_, i) => map(input[i]));
}
// Read only the public fields in the Rust contract. Never serialize an
// origin object, credential, extension definition or opaque policy revision.
function project(type, raw) {
    const source = record(raw), result = {};
    for (const [key, rule] of Object.entries(schema()[type])) {
        const value = source[key];
        if (Array.isArray(rule)) {
            if (!rule.includes(value))
                fail();
        }
        else if (rule === "text")
            text(value);
        else if (rule.startsWith("?") && value === undefined)
            continue;
        else if (typeof value !== rule.replace(/^\?/, ""))
            fail();
        result[key] = value;
    }
    return result;
}
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const compareRef = (a, b) => compare(a.kind, b.kind) || compare(a.id, b.id);
function issues(input, builtins, flags) {
    const unique = new Map(input.map(issue => [JSON.stringify(issue), issue]));
    builtins.forEach((issue, i) => {
        if (flags & (1 << i))
            unique.set(JSON.stringify(issue), { ...issue });
    });
    const { states } = schema();
    return [...unique.values()].sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state) ||
        compare(a.code, b.code) || compare(a.message, b.message));
}
// Only temporary integer slots enter the graph. Canonical ordering uses
// JavaScript UTF-16 comparison so persisted v1 revisions stay valid.
function graph(raw, request, explicit) {
    const refs = [], ids = new Map(), items = [];
    const { states, dependency } = schema();
    function slot(input) {
        const ref = project("ref", input);
        const key = JSON.stringify(ref);
        if (!ids.has(key))
            ids.set(key, refs.push(ref) - 1);
        return ids.get(key);
    }
    const nodes = list(raw, input => {
        const item = project("item", input);
        const { issues = [], requires = [] } = input;
        item.issues = list(issues, issue => project("issue", issue));
        items.push(item);
        return {
            id: slot(item), requires: list(requires, slot),
            issues: item.issues.map(issue => states.indexOf(issue.state)),
        };
    });
    const selection = request && {
        expected: list(raw, item => states.indexOf(item.state)),
        selected: list(request.selected, slot),
        explicit,
    };
    const result = decide("capabilities", "catalog", { items: nodes, selection });
    if (result.error)
        fail(result.error);
    if (selection)
        return result.selected;
    for (const [i, item] of items.entries()) {
        item.issues = issues(item.issues, dependency, result.flags[i]);
        item.requires = result.refs[i].map(index => ({ ...refs[index] })).sort(compareRef);
        item.state = states[result.states[i]];
    }
    return items;
}
export function resolveCapabilities(input) {
    const scope = project("scope", record(input).scope);
    const items = graph(input.items);
    const payload = { scope, version: text(input.version), items: items.toSorted(compareRef) };
    const revision = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
    return { scope, revision, items };
}
function admit(report, request, explicit) {
    const expected = project("scope", record(report).scope);
    const actual = project("scope", record(request).scope);
    if (JSON.stringify(actual) !== JSON.stringify(expected))
        fail("CAPABILITY_SCOPE_MISMATCH");
    if (text(request.revision) !== text(report.revision))
        fail("CAPABILITY_REVISION_MISMATCH");
    return graph(report.items, request, explicit);
}
export function requireCapabilities(report, request) {
    admit(report, request, false);
}
export function requireExtensionSelection(report, request) {
    return admit(report, request, true);
}
export function extensionCapabilities(catalog) {
    const { items, botDefaults = [] } = record(catalog);
    const defaults = new Set(list(botDefaults, text));
    const ids = new Set(), names = new Map(), entries = [], facts = [];
    function slot(input) {
        const name = text(input);
        if (!names.has(name))
            names.set(name, names.size);
        return names.get(name);
    }
    if (!Array.isArray(items))
        fail();
    for (const item of items) {
        const id = text(record(item).id);
        if (ids.has(id))
            fail();
        ids.add(id);
        if (item.kind === "prompt")
            continue;
        const { kind, enabled, available } = project("extension", item);
        entries.push({ kind, id, label: id, active: defaults.has(id) });
        facts.push({
            enabled, available,
            provides: kind === "skill" ? [] : list(item.tools, slot),
            requires: list(item.requiredTools, slot),
        });
    }
    const providers = decide("capabilities", "extensions", facts);
    return entries.map((item, i) => {
        const [flags, refs] = providers[i];
        item.issues = issues([], schema().provider, flags);
        item.requires = refs.map(index => project("ref", entries[index])).sort(compareRef);
        return item;
    });
}
//# sourceMappingURL=capabilities.mjs.map
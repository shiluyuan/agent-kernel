//! The adapters intern public names before calling this module. Indices are
//! local to one call. No labels, extension definitions or policy data enter it.
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, from_value, json};
use std::collections::{BTreeMap, BTreeSet, VecDeque};

mod catalog;

#[cfg(test)]
mod tests;

const BLOCKED: u8 = 0;
const READY: u8 = 3;

#[derive(Deserialize)]
struct Node {
    issues: Vec<u8>,
    requires: Vec<Option<usize>>,
}

#[derive(Deserialize)]
struct Selection {
    expected: Vec<i8>,
    selected: Vec<Option<usize>>,
    explicit: bool,
}

#[derive(Deserialize)]
struct Graph {
    nodes: Vec<Node>,
    selection: Option<Selection>,
}

fn evaluate(graph: Graph) -> Result<Value> {
    const MISSING: u8 = 1;
    const UNREADY: u8 = 2;
    const CYCLE: u8 = 4;
    let n = graph.nodes.len();
    let mut flags = vec![0u8; n];
    let mut states = vec![READY; n];
    let mut pending = vec![0usize; n];
    let mut dependents = vec![Vec::new(); n];
    let mut queue = VecDeque::new();

    for (i, node) in graph.nodes.iter().enumerate() {
        for &issue in &node.issues {
            ensure!(issue < READY, "invalid issue state");
            states[i] = states[i].min(issue);
        }
        for &dep in &node.requires {
            if let Some(dep) = dep {
                ensure!(dep < n, "invalid dependency index");
                dependents[dep].push(i);
                pending[i] += 1;
            } else {
                states[i] = BLOCKED;
                flags[i] |= MISSING;
            }
        }
        if pending[i] == 0 {
            queue.push_back(i);
        }
    }
    // Iterative topological traversal, including long chains in reverse order.
    while let Some(i) = queue.pop_front() {
        for &next in &dependents[i] {
            if states[i] != READY {
                flags[next] |= UNREADY;
                states[next] = BLOCKED;
            }
            pending[next] -= 1;
            if pending[next] == 0 {
                queue.push_back(next);
            }
        }
    }
    for (i, &left) in pending.iter().enumerate() {
        if left > 0 {
            // Includes dependents of a cycle, which cannot become ready.
            states[i] = BLOCKED;
            flags[i] |= CYCLE;
        }
    }
    if let Some(selection) = graph.selection {
        return Ok(admit(&graph.nodes, &states, selection));
    }
    Ok(json!({"states": states, "flags": flags}))
}

fn admit(nodes: &[Node], states: &[u8], input: Selection) -> Value {
    if states.iter().map(|&s| s as i8).ne(input.expected) {
        return json!({"error":"INVALID_CAPABILITIES"});
    }
    let mut selected = BTreeSet::new();
    for entry in input.selected {
        let Some(i) = entry.filter(|&i| i < nodes.len()) else {
            return json!({"error":"CAPABILITY_NOT_FOUND"});
        };
        if !selected.insert(i) {
            return json!({"error":"INVALID_CAPABILITIES"});
        }
        if states[i] != READY {
            return json!({"error":"CAPABILITY_NOT_READY"});
        }
    }
    // A workspace binds only explicitly named extensions. A public readiness
    // check can select a model without listing its entire transitive closure.
    if input.explicit {
        for &i in &selected {
            if nodes[i]
                .requires
                .iter()
                .any(|r| r.is_none_or(|d| !selected.contains(&d)))
            {
                return json!({"error":"CONFLICT"});
            }
        }
    }
    // Catalog order preserves the host's authorization callback order.
    json!({"selected": selected})
}

#[derive(Deserialize)]
struct Extension {
    enabled: bool,
    available: bool,
    provides: Vec<usize>,
    requires: Vec<usize>,
}

fn extensions(items: Vec<Extension>) -> Value {
    const DISABLED: u8 = 1;
    const UNAVAILABLE: u8 = 2;
    const MISSING: u8 = 4;
    const AMBIGUOUS: u8 = 8;
    let mut providers = BTreeMap::new();
    for (i, item) in items.iter().enumerate() {
        for &name in &item.provides {
            let slot = providers.entry(name).or_insert(Some(i));
            if *slot != Some(i) {
                *slot = None;
            }
        }
    }
    Value::Array(
        items
            .iter()
            .map(|item| {
                let mut flags = if !item.enabled {
                    DISABLED
                } else if !item.available {
                    UNAVAILABLE
                } else {
                    0
                };
                let mut refs = BTreeSet::new();
                for name in &item.requires {
                    match providers.get(name) {
                        None => flags |= MISSING,
                        Some(None) => flags |= AMBIGUOUS,
                        Some(Some(i)) => {
                            refs.insert(i);
                        }
                    }
                }
                json!([flags, refs])
            })
            .collect(),
    )
}

#[derive(Deserialize)]
struct Registry {
    runtime: (usize, usize),
    runtimes: Vec<(usize, usize, bool, Vec<usize>)>,
    tools: Vec<(usize, usize)>,
    skills: BTreeSet<usize>,
    extensions: Vec<(usize, bool)>,
    skills_capability: usize,
    requested: [Vec<usize>; 4],
}

fn registry(input: Registry) -> Value {
    let runtime = input.runtimes.iter().find(|r| (r.0, r.1) == input.runtime);
    let mut errors = Vec::new();
    if !runtime.is_some_and(|r| r.2) {
        errors.push(("runtime_unavailable", 0, 0));
    }
    let supported: BTreeSet<_> = runtime
        .into_iter()
        .flat_map(|r| r.3.iter().copied())
        .collect();
    // Preserve first-match behavior for duplicate catalog names.
    let tools: BTreeMap<_, _> = input.tools.into_iter().rev().collect();
    let extensions: BTreeMap<_, _> = input.extensions.into_iter().rev().collect();
    for (group, names) in input.requested.iter().enumerate() {
        for (position, name) in names.iter().enumerate() {
            let code = match group {
                0 if !supported.contains(name) => "capability_unavailable",
                1 => match tools.get(name) {
                    None => "tool_unknown",
                    Some(required) if !supported.contains(required) => "tool_unavailable",
                    _ => continue,
                },
                2 if !input.skills.contains(name) => "skill_unknown",
                2 if !supported.contains(&input.skills_capability) => "skill_unavailable",
                3 => match extensions.get(name) {
                    None => "extension_unknown",
                    Some(false) => "extension_unavailable",
                    _ => continue,
                },
                _ => continue,
            };
            errors.push((code, group, position));
        }
    }
    json!(errors)
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    match op {
        "schema" => Ok(catalog::schema()),
        "catalog" => catalog::project(from_value(arg)?),
        "evaluate" => evaluate(from_value(arg)?),
        "extensions" => Ok(extensions(from_value(arg)?)),
        "registry" => Ok(registry(from_value(arg)?)),
        "toggle" => {
            let (enable, available, disabled, issues): (bool, bool, bool, Vec<bool>) =
                from_value(arg)?;
            Ok(json!(
                !enable
                    || ((available || disabled)
                        && issues.iter().all(|&only_disabled| only_disabled))
            ))
        }
        _ => bail!("unknown capability operation"),
    }
}

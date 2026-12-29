//! A public capability report carries only the allowlisted fields below.
//! External identifiers remain local slots, including unresolved references.
use super::{Graph, Node, Selection, evaluate};
use anyhow::Result;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

const KINDS: &[&str] = &["runtime", "model", "skill", "tool", "mcp"];
const STATES: &[&str] = &["blocked", "disabled", "unavailable", "ready"];

pub(super) fn schema() -> Value {
    let issue = |state: usize, code: &str, message: &str| json!({"state":STATES[state],"code":code,"message":message});
    json!({
        "states": STATES,
        "scope":{"botId":"text","conversationId":"text","mode":["chat","task"]},
        "ref":{"kind":KINDS,"id":"text"},
        "item":{"kind":KINDS,"id":"text","label":"text","description":"?string","active":"?boolean"},
        "issue":{"state":&STATES[..3],"code":"text","message":"text"},
        "extension":{"kind":&KINDS[2..],"id":"text","enabled":"boolean","available":"boolean"},
        "dependency":[
            issue(0,"DEPENDENCY_MISSING","缺少必需的能力"),
            issue(0,"DEPENDENCY_NOT_READY","所需能力当前不可用"),
            issue(0,"DEPENDENCY_CYCLE","依赖链中存在循环"),
        ],
        "provider":[
            issue(1,"EXTENSION_DISABLED","扩展已停用"),
            issue(2,"EXTENSION_UNAVAILABLE","当前引擎或策略不支持此扩展"),
            issue(0,"TOOL_PROVIDER_MISSING","未找到所需工具的提供方"),
            issue(0,"TOOL_PROVIDER_AMBIGUOUS","所需工具存在多个提供方"),
        ]
    })
}

#[derive(Deserialize)]
pub(super) struct Item {
    id: usize,
    requires: BTreeSet<usize>,
    issues: Vec<u8>,
}

#[derive(Deserialize)]
pub(super) struct Catalog {
    items: Vec<Item>,
    selection: Option<Selection>,
}

pub(super) fn project(input: Catalog) -> Result<Value> {
    let ids: BTreeMap<_, _> = input
        .items
        .iter()
        .enumerate()
        .map(|(i, v)| (v.id, i))
        .collect();
    if ids.len() != input.items.len() {
        return Ok(json!({"error":"INVALID_CAPABILITIES"}));
    }
    let selection = input.selection.map(|mut s| {
        for id in &mut s.selected {
            *id = id.and_then(|v| ids.get(&v).copied());
        }
        s
    });
    let mut refs = Vec::with_capacity(input.items.len());
    let nodes = input
        .items
        .into_iter()
        .map(|item| {
            let requires = item
                .requires
                .iter()
                .map(|id| ids.get(id).copied())
                .collect();
            if selection.is_none() {
                refs.push(item.requires);
            }
            Node {
                issues: item.issues,
                requires,
            }
        })
        .collect();
    let mut result = evaluate(Graph { nodes, selection })?;
    if result.get("flags").is_some() {
        result["refs"] = json!(refs);
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_identity_slots_never_become_selection_indices() {
        let mut input = json!({"items":[
            {"id":5, "issues":[], "requires":[1,1]},
            {"id":1, "issues":[], "requires":[]}
        ]});
        let run = |arg| project(serde_json::from_value(arg).unwrap()).unwrap();
        assert_eq!(run(input.clone())["refs"], json!([[1], []]));
        input["selection"] = json!({"expected":[3,3],"explicit":true,"selected":[1,5]});
        assert_eq!(run(input.clone())["selected"], json!([0, 1]));
        input["selection"]["selected"] = json!([0]);
        assert_eq!(run(input)["error"], "CAPABILITY_NOT_FOUND");
    }
}

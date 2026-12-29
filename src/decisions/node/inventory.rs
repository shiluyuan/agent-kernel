//! Offline bundle review. Only availability bits, access levels and revision
//! equality are needed. The adapter attaches local labels to the findings.
use crate::policy::inventory::{self, Access, Availability};
use anyhow::{Result, ensure};
use serde_json::{Value, json};

const GROUPS: [(&str, &str); 5] = [
    ("backend", "availableBackends"),
    ("capability", "availableCapabilities"),
    ("tool", "availableTools"),
    ("skill", "availableSkills"),
    ("extension", "availableExtensions"),
];

pub fn fields() -> Value {
    GROUPS.iter().map(|(_, key)| Value::from(*key)).collect()
}

fn access(write: bool) -> Access {
    if write {
        Access::ReadWrite
    } else {
        Access::ReadOnly
    }
}

pub fn check(facts: Value) -> Result<Value> {
    let mut findings = vec![];
    for (i, resource) in facts[0].as_array().into_iter().flatten().enumerate() {
        let (write, grant, current): (bool, Option<bool>, bool) =
            serde_json::from_value(resource.clone())?;
        let reason = match inventory::check(access(write), grant.map(access), current) {
            Availability::Available => continue,
            Availability::Missing => "resource_unavailable",
            Availability::RevisionMismatch => "resource_revision_mismatch",
            Availability::ReadOnly => "resource_read_only",
        };
        findings.push(json!([GROUPS.len(), i, reason]));
    }
    ensure!(
        facts[1]
            .as_array()
            .is_some_and(|items| items.len() == GROUPS.len())
    );
    for (group, (kind, _)) in GROUPS.iter().enumerate() {
        let values = &facts[1][group];
        if values.is_null() {
            continue;
        }
        let Some(rows) = values.as_array() else {
            return Ok(json!({"error":format!("Invalid inventory for {kind}")}));
        };
        for (i, present) in rows.iter().enumerate() {
            if present != true {
                findings.push(json!([group, i, format!("{kind}_unavailable")]));
            }
        }
    }
    Ok(Value::Array(findings))
}

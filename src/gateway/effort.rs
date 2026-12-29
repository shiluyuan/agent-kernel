//! Canonical wire levels shared by model routing and provider adapters.
use anyhow::{Result, ensure};
use serde_json::{Value, json};

pub const LEVELS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
pub fn validate_effort(value: &str) -> Result<()> {
    ensure!(LEVELS.contains(&value), "unsupported reasoningEffort");
    Ok(())
}
pub fn supported(mode: Option<&str>) -> &'static [&'static str] {
    match mode {
        Some("adaptive") => &["none", "low", "medium", "high", "xhigh", "max"],
        Some("budget") => &["none", "low", "medium", "high"],
        _ => &[],
    }
}

/// Read only public model IDs and recognized reasoning capabilities. Unknown
/// vendor fields, credentials and diagnostics must not enter public catalogs.
pub fn catalog(data: &[Value]) -> Value {
    let mut names = std::collections::BTreeSet::new();
    let mut policies = vec![];
    for item in data {
        let Some(name) = item["id"].as_str().map(str::trim) else {
            continue;
        };
        if name.is_empty()
            || name.encode_utf16().count() > 120
            || name.chars().any(|c| c.is_whitespace() || c.is_control())
            || !names.insert(name)
        {
            continue;
        }
        let levels = item
            .pointer("/capabilities/reasoning/effort")
            .or_else(|| item.get("supported_reasoning_levels"))
            .or_else(|| item.get("reasoning_efforts"));
        if let Some(items) = levels.and_then(Value::as_array) {
            let efforts: Vec<_> = LEVELS
                .iter()
                .copied()
                .filter(|e| {
                    items
                        .iter()
                        .any(|v| v.as_str().or_else(|| v["effort"].as_str()) == Some(*e))
                })
                .collect();
            if !efforts.is_empty() {
                policies.push(json!({"model":name,"efforts":efforts}));
            }
        }
        if names.len() == 500 {
            break;
        }
    }
    let mut result = json!({"models":names});
    if !policies.is_empty() {
        result["policies"] = Value::Array(policies)
    }
    result
}

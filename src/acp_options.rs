use serde_json::{Value, json};
fn option(id: &Value, label: &Value) -> Option<Value> {
    let id = id.as_str()?;
    if id.trim().is_empty() || id.chars().count() > 512 {
        return None;
    }
    Some(
        json!({"id":id,"label":label.as_str().unwrap_or(id).chars().take(512).collect::<String>()}),
    )
}
fn choices(v: &Value) -> Vec<Value> {
    let mut list = Vec::new();
    for o in v.as_array().into_iter().flatten() {
        if let Some(group) = o["options"].as_array() {
            for child in group {
                if let Some(c) = option(&child["value"], &child["name"]) {
                    list.push(c);
                }
            }
        } else if let Some(c) = option(&o["value"], &o["name"]) {
            list.push(c);
        }
    }
    list.truncate(256);
    list
}
pub fn settings(v: &Value) -> Value {
    // ACP configOptions is a replacement, while run.options is a patch.
    // Explicit arrays invalidate selections for removed categories.
    let mut result = if v["configOptions"].is_array() {
        json!({"modes":[],"models":[]})
    } else {
        json!({})
    };
    if let Some(legacy) = v["modes"]["availableModes"].as_array() {
        result["modes"] = json!(
            legacy
                .iter()
                .filter_map(|m| option(&m["id"], &m["name"]))
                .take(256)
                .collect::<Vec<_>>()
        );
        if let Some(m) = v["modes"]["currentModeId"].as_str() {
            result["currentModeId"] = json!(m);
        }
    }
    for c in v["configOptions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|c| c["type"] == "select")
    {
        let (items, selected) = match c["category"].as_str() {
            Some("model") => ("models", "currentModelId"),
            Some("mode") => ("modes", "currentModeId"),
            _ => continue,
        };
        result[items] = json!(choices(&c["options"]));
        if let Some(id) = c["currentValue"].as_str() {
            result[selected] = json!(id);
        }
    }
    result
}
pub fn commands(v: &Value) -> Value {
    json!({"commands":v["availableCommands"].as_array().into_iter().flatten().filter_map(|c|option(&c["name"],&c["name"])).take(256).collect::<Vec<_>>()})
}

//! Public MCP inventory only. The adapter checks references for secrets,
//! keeps schemas in a private table and owns locale ordering and hashing.
//! The core validates identities and joins without receiving their contents.
use super::{Source, unique, valid_text};
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::{
    collections::{BTreeSet, HashSet},
    sync::LazyLock,
};

const TRANSPORTS: &[&str] = &["stdio", "http", "sse", "callback"];
const CAPABILITIES: &[&str] = &["mcp", "callback-tools"];
const SERVERS: usize = 64;
const TOOLS: usize = 256;

// Describe only fields that may be read. Free text is projected to opaque
// slots after local trimming. The original inputSchema is never serialized.
pub(super) static SHAPE: LazyLock<Value> = LazyLock::new(|| {
    let text = |name: &str, max: usize| json!({"local":name,"max":max});
    let reference = |name: &str| json!({"local":name,"reference":true,"max":512});
    let grants =
        |name: &str| json!([CAPABILITIES.len(),{"local":name,"max":64,"choices":CAPABILITIES}]);
    json!({"name":"MCP snapshot","fields":{
        "policyRef":reference("policyRef"), "workspaceRef":reference("workspaceRef"),
        "revision":null,
        "servers":[SERVERS,{"name":"MCP server","fields":{
            "transport":{"local":"server transport","max":32,"choices":TRANSPORTS},
            "id":reference("server id"), "name":text("server name",256),
            "version":text("server version",64)
        }}],
        "tools":[TOOLS,{"name":"MCP tool","fields":{
            "serverId":reference("tool serverId"),
            "requiredCapability":{"local":"tool capability","max":64,"choices":CAPABILITIES},
            "inputSchema":{"local":"schema"},
            "name":reference("tool name"),"description":text("tool description",4096)
        }}],
        "permissions":{"name":"MCP permission","fields":{
            "allowedCapabilities":grants("allowedCapabilities"),
            "deniedCapabilities":grants("deniedCapabilities")
        }}
    }})
});

fn check(input: &Value, shape: &Value, source: Source<'_>) -> Result<()> {
    let name = shape["name"].as_str().unwrap();
    let fields = shape["fields"].as_object().unwrap();
    let Some(data) = input.as_object() else {
        bail!(
            "Invalid MCP snapshot {}",
            match name {
                "MCP server" => "server",
                "MCP tool" => "tool",
                "MCP permission" => "permissions",
                _ => "inventory",
            }
        );
    };
    for key in data.keys() {
        ensure!(fields.contains_key(key), "Unknown {name} field {key}");
    }
    for (key, rule) in fields {
        let Some(max) = rule["max"].as_u64() else {
            continue;
        };
        let v = &input[key];
        if (key == "version" && !data.contains_key(key))
            || (key == "requiredCapability" && v.is_null())
        {
            continue;
        }
        ensure!(
            valid_text(v, max as usize, source),
            "Invalid MCP snapshot {}",
            rule["local"].as_str().unwrap()
        );
        match key.as_str() {
            "transport" => ensure!(
                TRANSPORTS.iter().any(|&t| v == t),
                "Unsupported MCP server transport"
            ),
            "requiredCapability" => ensure!(
                CAPABILITIES.iter().any(|&c| v == c),
                "Unsupported MCP tool capability"
            ),
            _ => (),
        }
    }
    Ok(())
}

fn reject(source: Source<'_>, reason: &str, argument: &Value) -> Result<Value> {
    if source.projected {
        // The adapter restores only this already checked, public label.
        Ok(json!({"rejection":reason, "argument":argument}))
    } else {
        bail!("{reason} {}", argument.as_str().unwrap_or_default())
    }
}

fn list<'a>(input: &'a Value, key: &str, max: usize) -> Result<&'a [Value]> {
    match input.get(key) {
        None => Ok(&[]),
        Some(Value::Array(values)) if values.len() <= max => Ok(values),
        _ => bail!("Invalid MCP snapshot {key}"),
    }
}

pub(super) fn normalize(input: &Value, source: Source<'_>) -> Result<Value> {
    check(input, &SHAPE, source)?;
    let fields = &SHAPE["fields"];
    let revision = match input.get("revision") {
        None => 0,
        Some(v) => match v.as_u64() {
            Some(n @ 0..=9_007_199_254_740_991) => n,
            _ => bail!("MCP snapshot revision must be a non-negative integer"),
        },
    };
    let servers = list(input, "servers", SERVERS)?;
    let tools = list(input, "tools", TOOLS)?;
    let mut ids = HashSet::new();
    let mut checked_servers = Vec::with_capacity(servers.len());
    for server in servers {
        check(server, &fields["servers"][1], source)?;
        ids.insert(&server["id"]);
        let mut row =
            json!({"id":server["id"],"name":server["name"],"transport":server["transport"]});
        if let Some(version) = server.get("version") {
            row["version"] = version.clone();
        }
        checked_servers.push(row);
    }
    ensure!(ids.len() == servers.len(), "Duplicate MCP snapshot server");
    let mut checked_tools = Vec::with_capacity(tools.len());
    for tool in tools {
        check(tool, &fields["tools"][1], source)?;
        if !ids.contains(&tool["serverId"]) {
            return reject(source, "Unknown MCP tool server", &tool["serverId"]);
        }
        let handle = &tool["inputSchema"];
        ensure!(
            handle.is_null() || handle.as_u64().is_some_and(|n| n < TOOLS as u64),
            "Invalid MCP schema handle"
        );
        let capability = &tool["requiredCapability"];
        checked_tools.push(json!({
            "name":tool["name"], "description":tool["description"], "serverId":tool["serverId"],
            "inputSchema":handle, "requiredCapability":if capability.is_null() { json!("mcp") } else { capability.clone() }
        }));
    }
    ensure!(
        unique(tools.iter().map(|tool| &tool["name"])),
        "Duplicate MCP snapshot tool"
    );
    let permissions = input.get("permissions");
    if let Some(entry) = permissions {
        check(entry, &fields["permissions"], source)?;
    }
    let mut grants = [BTreeSet::new(), BTreeSet::new()];
    for (set, key) in grants
        .iter_mut()
        .zip(["allowedCapabilities", "deniedCapabilities"])
    {
        let Some(values) = permissions
            .and_then(|p| p.get(key))
            .filter(|v| !v.is_null())
        else {
            continue;
        };
        let Some(entries) = values
            .as_array()
            .filter(|items| items.len() <= CAPABILITIES.len())
        else {
            bail!("Invalid MCP permission {key}")
        };
        for v in entries {
            ensure!(valid_text(v, 64, source), "Invalid MCP snapshot {key}");
            let Some(capability) = v.as_str().filter(|s| CAPABILITIES.contains(s)) else {
                return reject(source, "Unsupported MCP permission", v);
            };
            set.insert(capability);
        }
    }
    ensure!(
        grants[0].is_disjoint(&grants[1]),
        "MCP permissions cannot allow and deny the same capability"
    );
    Ok(json!({
        "kind":"agent-kernel.mcp-capability-snapshot","version":1,
        "policyRef":input["policyRef"],"workspaceRef":input["workspaceRef"],"revision":revision,
        "servers":checked_servers,"tools":checked_tools,
        "permissions":{"allowedCapabilities":grants[0],"deniedCapabilities":grants[1]}
    }))
}

/// Check a host's pre-sanitized, trimmed MCP inventory with local schema
/// handles. No transport details or raw schemas are accepted here.
pub fn normalize_mcp_inventory(input: &Value) -> Result<Value> {
    normalize(
        input,
        Source {
            drivers: &[],
            projected: false,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample() -> Value {
        json!({
            "policyRef":"p","workspaceRef":"w",
            "servers":[{"id":"s","name":"Service","transport":"http"}],
            "tools":[{"name":"lookup","description":"read","serverId":"s","inputSchema":0}],
            "permissions":{"allowedCapabilities":["mcp","mcp"]}
        })
    }

    #[test]
    fn defaults_join_known_servers_without_moving_tool_schemas() {
        let mut data = sample();
        let result = normalize_mcp_inventory(&data).unwrap();
        assert_eq!(result["revision"], 0);
        assert_eq!(result["tools"][0]["requiredCapability"], "mcp");
        assert_eq!(result["tools"][0]["inputSchema"], 0);
        assert_eq!(result["permissions"]["allowedCapabilities"], json!(["mcp"]));
        data["tools"][0]["inputSchema"] = json!({"type":"object"});
        assert!(normalize_mcp_inventory(&data).is_err());
        data["tools"][0]["inputSchema"] = json!(0);
        data["tools"][0]["serverId"] = json!("absent");
        assert_eq!(
            normalize_mcp_inventory(&data).unwrap_err().to_string(),
            "Unknown MCP tool server absent"
        );
    }

    #[test]
    fn inventory_rejects_duplicate_keys_conflicting_grants_and_transport_details() {
        for key in ["servers", "tools"] {
            let mut data = sample();
            data[key] = json!([data[key][0], data[key][0]]);
            assert!(normalize_mcp_inventory(&data).is_err());
        }
        let mut data = sample();
        data["permissions"]["deniedCapabilities"] = json!(["mcp"]);
        assert!(normalize_mcp_inventory(&data).is_err());
        let mut data = sample();
        data["servers"][0]["endpoint"] = json!("private");
        assert!(normalize_mcp_inventory(&data).is_err());
        let mut data = sample();
        data["servers"][0]["id"] = json!({"slot":0,"units":1});
        assert!(normalize_mcp_inventory(&data).is_err());
    }
}

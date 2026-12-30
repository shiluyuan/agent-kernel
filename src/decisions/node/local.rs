//! A local MCP provider may only receive values matching the approved field
//! types. Only scalar classes, cardinalities and validation facts enter here.
use anyhow::{Result, bail};
use serde_json::{Value, json};

#[derive(serde::Deserialize)]
struct Policy(bool, bool, bool, Option<u64>, Option<Vec<Option<u64>>>);

const MAX_ARGS: usize = 32;
const MAX_FIELD: u64 = 2048;
const MAX_FIELDS: usize = 16;
const KINDS: [&str; 4] = ["string", "integer", "number", "boolean"];

pub fn manifest() -> Value {
    json!({
        "snapshot":{
            "kind":"agent-kernel.mcp-capability-snapshot","version":1,
            "keys":["kind","version","policyRef","workspaceRef","revision","servers","tools","permissions","hash"],
            "depth":64,"items":256,"keyUnits":128,"textUnits":4096,
            "restricted":["url","uri","endpoint","header","headers","authorization","command","arg","args",
                "env","cwd","key","apikey","api_key","api-key","token","secret","password","credential","cookie"]
        },
        "maxFields":MAX_FIELDS,"kinds":KINDS,"maxArgs":MAX_ARGS,
        "client":[{"name":"agent-kernel","version":"1"},{"versionNegotiation":{"mode":"legacy"}}],
        "transport":{"stderr":"ignore","maxBufferSize":512*1024},
        "environment":{"PATH":"/usr/bin:/bin","LOGNAME":"","USER":"","SHELL":"","TERM":"dumb"}
    })
}

fn matches(expected: &str, fact: &Value) -> bool {
    match expected {
        "integer" => fact == "integer",
        "number" => fact == "integer" || fact == "number",
        "boolean" => fact == "boolean",
        "string" => fact.as_u64().is_some_and(|length| length <= MAX_FIELD),
        _ => false,
    }
}

pub fn validate(op: &str, facts: Value) -> Result<Value> {
    Ok(match op {
        "mcpPolicy" => {
            let Policy(readonly, paths, tool, timeout, arguments) = serde_json::from_value(facts)?;
            if !readonly
                || !paths
                || !tool
                || !timeout.is_some_and(|t| (1..=60_000).contains(&t))
                || arguments.as_ref().is_none_or(|a| a.len() > MAX_ARGS)
            {
                json!({"error":"Invalid local MCP policy"})
            } else if arguments
                .unwrap()
                .iter()
                .any(|n| n.is_none_or(|n| n > MAX_FIELD))
            {
                json!({"error":"Invalid local MCP arguments"})
            } else {
                Value::Null
            }
        }
        "mcpFields" => {
            let Some(rows) = facts.as_array().filter(|a| a.len() <= MAX_FIELDS) else {
                return Ok(json!({"error":"Invalid MCP fields"}));
            };
            let mut fields = Vec::with_capacity(rows.len());
            for row in rows {
                let Some(kind) = row.as_str().filter(|s| KINDS.contains(s)) else {
                    return Ok(json!({"error":"Invalid MCP field"}));
                };
                fields.push(if kind == "string" {
                    json!({"type":kind,"maxLength":MAX_FIELD})
                } else {
                    json!({"type":kind})
                });
            }
            Value::Array(fields)
        }
        "mcpInput" => {
            let (probe, missing, authorization, fields): (bool, bool, bool, Value) =
                serde_json::from_value(facts)?;
            if missing && !probe {
                json!({"error":"Missing MCP arguments"})
            } else if !authorization {
                json!({"error":"Invalid local MCP policy"})
            } else if missing {
                json!({"status":"ready"})
            } else if fields.as_array().is_some_and(|items| {
                items.len() <= MAX_FIELDS
                    && items
                        .iter()
                        .all(|row| row[0].as_str().is_some_and(|ty| matches(ty, &row[1])))
            }) {
                Value::Null
            } else {
                json!({"error":"Invalid MCP arguments"})
            }
        }
        "mcpExport" => {
            let (readonly, destructive, object, required, fields) = serde_json::from_value(facts)?;
            if crate::policy::inventory::mcp_readonly(
                readonly,
                destructive,
                object,
                required,
                fields,
            ) {
                Value::Null
            } else {
                json!({"error":"MCP export does not match the read-only policy"})
            }
        }
        "mcpReply" => {
            let (failed, structured, text): (bool, Option<bool>, bool) =
                serde_json::from_value(facts)?;
            match (failed, structured, text) {
                (true, _, _) => json!({"error":"MCP call failed"}),
                (_, Some(true), _) => json!("structuredContent"),
                (_, None, true) => json!("text"),
                _ => json!({"error":"Unsupported MCP result"}),
            }
        }
        "mcpResult" => match facts.as_u64() {
            None => json!({"error":"Invalid MCP result"}),
            Some(0..=65_536) => json!({"status":"succeeded"}),
            Some(_) => json!({"error":"MCP result too large"}),
        },
        "mcpPage" => {
            let (matches, more, valid, seen): (usize, bool, bool, usize) =
                serde_json::from_value(facts)?;
            if matches > 1 {
                json!({"error":"Duplicate MCP export"})
            } else if more && (!valid || seen >= 15) {
                json!({"error":"Invalid MCP page cursor"})
            } else if !more && matches == 0 {
                json!({"error":"Registered MCP export missing"})
            } else {
                Value::Null
            }
        }
        _ => bail!("invalid local MCP policy operation"),
    })
}

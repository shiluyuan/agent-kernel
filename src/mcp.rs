use crate::config::Launch;
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, BTreeSet};

impl Launch {
    /// Render trusted server descriptors into the backend's wire representation.
    pub fn mcp(&self) -> Result<BTreeMap<String, Value>> {
        let mut selected = BTreeMap::<&str, BTreeSet<&str>>::new();
        for binding in &self.spec.tools {
            if let Some(server) = self.policy.tools[&binding.name].mcp_server.as_deref() {
                selected.entry(server).or_default().insert(&binding.name);
            }
        }
        selected
            .into_iter()
            .map(|(name, allowed)| {
                let server = &self.policy.mcp_servers[name];
                if self.spec.backend.starts_with("acp") {
                    let exports = server["exportedTools"]
                        .as_array()
                        .context("ACP MCP requires a trusted exportedTools manifest")?
                        .iter()
                        .map(|v| v.as_str().context("invalid MCP tool name"))
                        .collect::<Result<BTreeSet<_>>>()?;
                    ensure!(
                        allowed == exports,
                        "ACP requires the complete authorized server tool set"
                    );
                }
                let transport = server["type"].as_str().unwrap_or("stdio");
                let mut result = Map::new();
                if transport == "stdio" {
                    let cmd = server["command"].as_str().context("invalid MCP command")?;
                    ensure!(
                        std::path::Path::new(cmd).is_absolute(),
                        "MCP executable must be absolute"
                    );
                    let args = server.get("args").cloned().unwrap_or(json!([]));
                    ensure!(
                        args.as_array()
                            .is_some_and(|v| v.iter().all(Value::is_string)),
                        "invalid MCP arguments"
                    );
                    result.insert("command".into(), json!(cmd));
                    result.insert("args".into(), args);
                    let env = pairs(server.get("env"))?;
                    if self.spec.backend == "acp-v1" {
                        result.insert("env".into(), list_pairs(env));
                    } else {
                        result.insert("env".into(), json!(env));
                        if self.spec.backend == "claude" {
                            result.insert("type".into(), json!("stdio"));
                        }
                    }
                } else if matches!(transport, "http" | "sse") {
                    let url = server["url"].as_str().context("missing MCP url")?;
                    ensure!(
                        url.starts_with("https://") || url.starts_with("http://"),
                        "invalid MCP URL"
                    );
                    result.insert("url".into(), json!(url));
                    let headers = pairs(server.get("headers"))?;
                    if self.spec.backend == "codex" {
                        ensure!(transport == "http", "Codex SSE transport unsupported");
                        result.insert("http_headers".into(), json!(headers));
                    } else {
                        result.insert("type".into(), json!(transport));
                        result.insert(
                            "headers".into(),
                            if self.spec.backend == "acp-v1" {
                                list_pairs(headers)
                            } else {
                                json!(headers)
                            },
                        );
                    }
                } else {
                    bail!("unknown MCP transport");
                }
                if self.spec.backend == "codex" {
                    result.insert("enabled_tools".into(), json!(allowed));
                }
                Ok((name.to_owned(), Value::Object(result)))
            })
            .collect()
    }
}
fn pairs(v: Option<&Value>) -> Result<BTreeMap<String, String>> {
    match v {
        None => Ok(BTreeMap::new()),
        Some(v) => {
            serde_json::from_value(v.clone()).context("expected string map in MCP configuration")
        }
    }
}
fn list_pairs(entries: BTreeMap<String, String>) -> Value {
    json!(
        entries
            .into_iter()
            .map(|(name, value)| json!({"name":name,"value":value}))
            .collect::<Vec<_>>()
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Input};
    fn run(backend: &str, exposed: Value) -> Result<BTreeMap<String, Value>> {
        let executable = std::env::current_exe()?;
        let cfg: Config = serde_json::from_value(json!({
            "backends":{backend:{"command":executable}},
            "policies":{"restricted":{"backends":[backend],"workspaces":["x"],"capabilities":["mcp"],
                "tools":{"find":{"description":"Find","inputSchema":{"type":"object"},"mcpServer":"tools"}},
                "mcpServers":{"tools":{"type":"http","url":"https://example.invalid/mcp","headers":{"X-Service":"fixture"},"exportedTools":exposed}}
            }},"workspaces":{"x":std::env::current_dir()?}
        }))?;
        let input: Input = serde_json::from_value(
            json!({"backend":backend,"executionId":"x","epoch":"1","sessionId":"s","runId":"r","policyRef":"restricted","workspaceRef":"x","input":"hello","requiredCapabilities":["mcp"],"tools":[{"name":"find","transport":"mcp"}]}),
        )?;
        cfg.prepare(input)?.mcp()
    }
    #[test]
    fn server_contracts_follow_native_transport_and_enforce_acp_exports() {
        let acp = run("acp-v1", json!(["find"])).unwrap();
        assert_eq!(
            acp["tools"]["headers"],
            json!([{"name":"X-Service","value":"fixture"}])
        );
        assert!(run("acp-v1", json!(["find", "admin"])).is_err());
        let codex = run("codex", Value::Null).unwrap();
        assert_eq!(codex["tools"]["enabled_tools"], json!(["find"]));
        let claude = run("claude", Value::Null).unwrap();
        assert_eq!(claude["tools"]["headers"]["X-Service"], "fixture");
    }
}

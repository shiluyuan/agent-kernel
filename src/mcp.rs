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
                let behavior = crate::harness::mcp_behavior(&self.spec.backend)?;
                if behavior.requires_complete_exports {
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
                    if behavior.env_as_pairs {
                        result.insert("env".into(), list_pairs(env));
                    } else {
                        result.insert("env".into(), json!(env));
                        if behavior.include_stdio_type {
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
                    if behavior.http_headers_key {
                        ensure!(
                            behavior.supports_sse || transport == "http",
                            "MCP SSE transport unsupported"
                        );
                        result.insert("http_headers".into(), json!(headers));
                    } else {
                        result.insert("type".into(), json!(transport));
                        result.insert(
                            "headers".into(),
                            if behavior.headers_as_pairs {
                                list_pairs(headers)
                            } else {
                                json!(headers)
                            },
                        );
                    }
                } else {
                    bail!("unknown MCP transport");
                }
                if behavior.enabled_tools_key {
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

// Managed extensions are serialized to disk and returned by extensions.get.
// Credentials belong in the host's fixed, independently authorized server policy.
fn validate_registered_headers(headers: Option<&Value>) -> Result<()> {
    let mut names = BTreeSet::new();
    for (name, value) in pairs(headers)? {
        let name = name.to_ascii_lowercase();
        ensure!(
            !name.is_empty()
                && name
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+-.^_`|~".contains(&b))
                && value.bytes().all(|b| b == b'\t' || !b.is_ascii_control()),
            "invalid MCP header"
        );
        let normalized: String = name.chars().filter(char::is_ascii_alphanumeric).collect();
        let scheme = value.split_ascii_whitespace().next().unwrap_or_default();
        ensure!(
            ![
                "authorization",
                "cookie",
                "apikey",
                "subscriptionkey",
                "token",
                "secret",
                "password",
                "credential",
                "signature",
                "auth"
            ]
            .iter()
            .any(|suffix| normalized.ends_with(suffix))
                && !["Bearer", "Basic", "Digest", "Negotiate"]
                    .iter()
                    .any(|s| scheme.eq_ignore_ascii_case(s)),
            "MCP credentials require a fixed server policy"
        );
        ensure!(names.insert(name), "duplicate MCP header");
    }
    Ok(())
}

/// Validate a user-registered descriptor before it is persisted. Secrets stay in the trusted store.
pub fn validate_descriptor(s: &Value) -> Result<()> {
    let obj = s.as_object().context("invalid MCP descriptor")?;
    match s["type"].as_str() {
        Some("stdio") => {
            ensure!(
                obj.keys()
                    .all(|k| matches!(k.as_str(), "type" | "command" | "args" | "env")),
                "invalid stdio descriptor"
            );
            ensure!(
                s["command"]
                    .as_str()
                    .is_some_and(|v| crate::catalog::executable(std::path::Path::new(v))),
                "MCP executable unavailable"
            );
            ensure!(
                s.get("args")
                    .is_none_or(|v| v.as_array().is_some_and(|a| a.iter().all(Value::is_string))),
                "invalid MCP args"
            );
            pairs(s.get("env"))?;
        }
        Some("http" | "sse") => {
            ensure!(
                obj.keys()
                    .all(|k| matches!(k.as_str(), "type" | "url" | "headers")),
                "invalid remote descriptor"
            );
            let url = fluent_uri::Uri::parse(s["url"].as_str().context("missing MCP url")?)
                .map_err(|_| anyhow::anyhow!("invalid MCP URL"))?;
            ensure!(
                matches!(url.scheme().as_str(), "http" | "https")
                    && url
                        .authority()
                        .is_some_and(|a| !a.host().is_empty() && a.userinfo().is_none())
                    && url.fragment().is_none(),
                "invalid MCP URL"
            );
            validate_registered_headers(s.get("headers"))?;
        }
        _ => bail!("invalid MCP transport"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, Input};
    #[test]
    fn registered_headers_are_case_insensitive_and_reject_credentials() {
        for headers in [
            json!({"AuThOrIzAtIoN":"marker"}),
            json!({"X-API_Key":"marker"}),
            json!({"Cookie":"marker"}),
            json!({"X-Session-Token":"marker"}),
            json!({"X-Custom":" bearer marker"}),
            json!({"X-Service":"ok\r\nAuthorization: marker"}),
            json!({"X-Service":"one","x-service":"two"}),
            json!({"invalid name":"marker"}),
        ] {
            let err = validate_registered_headers(Some(&headers)).unwrap_err();
            assert!(!err.to_string().contains("marker"));
        }
        validate_registered_headers(Some(
            &json!({"X-Service":"receipt","Accept-Language":"zh-CN"}),
        ))
        .unwrap();
    }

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

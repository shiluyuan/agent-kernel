use crate::config::{Config, Policy, Program};
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

pub(crate) fn executable(path: &std::path::Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.is_absolute()
        && path
            .metadata()
            .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}
impl Config {
    pub(crate) fn backend_features(backend: &str) -> &'static [&'static str] {
        match backend {
            "codex" => &[
                "approval",
                "interaction",
                "native-resume",
                "system-prompt",
                "steer",
                "prompt-injection",
                "image-input",
                "file-diffs",
                "terminal-output",
                "skills",
                "callback-tools",
                "mcp",
                "stream",
            ],
            "bridge-v1" => &[
                "stream",
                "native-resume",
                "interaction",
                "approval",
                "callback-tools",
                "system-prompt",
                "mcp",
                "image-input",
                "file-diffs",
                "terminal-output",
            ],
            "dsh" => &[
                "mcp",
                "image-input",
                "native-resume",
                "interaction",
                "system-prompt",
                "prompt-injection",
                "callback-tools",
                "stream",
            ],
            "claude" => &[
                "image-input",
                "approval",
                "native-resume",
                "system-prompt",
                "prompt-injection",
                "mcp",
                "stream",
            ],
            "acp-v1" => &[
                "session-options",
                "image-input",
                "file-diffs",
                "approval",
                "native-resume",
                "mcp",
                "stream",
            ],
            #[cfg(feature = "acp-v2")]
            "acp-v2" => &["stream"],
            _ => &[],
        }
    }
    pub(crate) fn allowed_features(policy: &Policy, backend: &str) -> Vec<String> {
        Self::backend_features(backend)
            .iter()
            .filter(|f| policy.capabilities.iter().any(|s| s == **f))
            .map(|s| s.to_string())
            .collect()
    }
    /// Inspect configured executables without spawning them or exposing command arguments.
    pub fn doctor(&self) -> Value {
        let inspect = |backend: &str, program: &Program| {
            let path = &program.command;
            let state = if !path.is_absolute() || !path.is_file() {
                "missing"
            } else if !executable(path) {
                "not_executable"
            } else if backend == "acp-v2" && !cfg!(feature = "acp-v2") {
                "feature_disabled"
            } else {
                "installed_unverified"
            };
            serde_json::json!({"state": state, "command": path})
        };
        let backends: serde_json::Map<_, _> = self
            .backends
            .iter()
            .map(|(name, p)| (name.clone(), inspect(name, p)))
            .collect();
        let acp: serde_json::Map<_, _> = self
            .acp_agents
            .iter()
            .map(|(name, p)| (name.clone(), inspect("acp-v1", p)))
            .collect();
        let bridges: serde_json::Map<_, _> = self
            .bridge_agents
            .iter()
            .map(|(name, b)| (name.clone(), inspect("bridge-v1", &b.program)))
            .collect();
        serde_json::json!({"kernelVersion":env!("CARGO_PKG_VERSION"),"protocol":1,
            "backends":backends,"acpAgents":acp,"bridgeAgents":bridges})
    }
    pub fn catalog(&self, policy_ref: &str, workspace_ref: &str) -> Result<Value> {
        let policy = self.policies.get(policy_ref).context("unknown policyRef")?;
        ensure!(
            self.workspaces
                .get(workspace_ref)
                .is_some_and(|p| p.is_absolute() && p.is_dir())
                && policy.workspaces.iter().any(|w| w == workspace_ref),
            "policy denies workspace"
        );
        let mut entries = Vec::new();
        for backend in &policy.backends {
            if Self::backend_features(backend).is_empty() {
                continue;
            }
            let mut add = |program: &Program,
                           alias: Option<&str>,
                           declared: Option<&Vec<String>>| {
                let mut features = Self::allowed_features(policy, backend);
                if let Some(declared) = declared {
                    features.retain(|f| declared.contains(f));
                }
                let mut e = serde_json::json!({"backend":backend,"available":executable(&program.command),"capabilities":features,"negotiatedAtStart":backend.starts_with("acp-")});
                if let Some(name) = alias {
                    e["agentRef"] = serde_json::json!(name);
                }
                entries.push(e);
            };
            if backend == "bridge-v1" {
                for name in &policy.bridge_agents {
                    if let Some(b) = self.bridge_agents.get(name) {
                        add(&b.program, Some(name), Some(&b.capabilities));
                    }
                }
                continue;
            }
            if let Some(p) = self.backends.get(backend) {
                add(p, None, None);
            }
            if backend.starts_with("acp-") {
                for name in &policy.acp_agents {
                    if let Some(p) = self.acp_agents.get(name) {
                        add(p, Some(name), None);
                    }
                }
            }
        }
        let tools = policy
            .tools
            .iter()
            .map(|(name, tool)| {
                let mut item = json!({
                    "name": name,
                    "description": tool.description,
                    "inputSchema": tool.input_schema,
                    "transport": if tool.mcp_server.is_some() { "mcp" } else { "callback" },
                    "requiredCapability": if tool.mcp_server.is_some() { "mcp" } else { "callback-tools" },
                });
                if let Some(descriptor) = policy.tool_descriptors.get(name) {
                    item["descriptor"] = json!(descriptor);
                }
                item
            })
            .collect::<Vec<_>>();
        let mcp_servers = policy
            .mcp_servers
            .iter()
            .map(|(name, descriptor)| {
                json!({
                    "name": name,
                    "transport": descriptor["type"].as_str().unwrap_or("unknown"),
                    "requiredCapability": "mcp",
                })
            })
            .collect::<Vec<_>>();
        let skills = policy
            .skills
            .keys()
            .map(|name| json!({"name": name, "requiredCapability": "skills"}))
            .collect::<Vec<_>>();
        Ok(json!({
            "catalogVersion": 1,
            "backends": entries,
            "tools": tools,
            "mcpServers": mcp_servers,
            "skills": skills,
            "models": crate::model::catalog_for_policy(
                &self.model_profiles,
                &self.model_gateways,
                &policy.model_profiles,
                &policy.model_gateways,
            ),
        }))
    }
}

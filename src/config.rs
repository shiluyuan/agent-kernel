use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf};

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    pub workspaces: BTreeMap<String, PathBuf>,
    pub policies: BTreeMap<String, Policy>,
    pub backends: BTreeMap<String, Program>,
    #[serde(default)]
    pub acp_agents: BTreeMap<String, Program>,
    #[serde(default)]
    pub credentials: BTreeMap<String, Vec<String>>,
    #[serde(default = "default_timeout")]
    pub timeout_seconds: u64,
}
fn default_timeout() -> u64 {
    300
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Program {
    pub command: PathBuf,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub inherit_env: Vec<String>,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Policy {
    #[serde(default)]
    pub acp_agents: Vec<String>,
    pub backends: Vec<String>,
    pub workspaces: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub credentials: Vec<String>,
    #[serde(default)]
    pub tools: BTreeMap<String, Tool>,
    #[serde(default)]
    pub mcp_servers: BTreeMap<String, Value>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Tool {
    pub description: String,
    pub input_schema: Value,
    #[serde(default)]
    pub mcp_server: Option<String>,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub execution_id: String,
    pub epoch: String,
    pub session_id: String,
    pub run_id: String,
    pub backend: String,
    pub agent_ref: Option<String>,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub input: String,
    pub required_capabilities: Vec<String>,
    pub model: Option<String>,
    pub system_prompt: Option<String>,
    pub native_session_id: Option<String>,
    pub credential_ref: Option<String>,
    #[serde(default)]
    pub tools: Vec<ToolBinding>,
}
#[derive(Clone, Deserialize)]
pub struct ToolBinding {
    pub name: String,
    pub transport: String,
}
#[derive(Clone)]
pub struct Launch {
    pub spec: Input,
    pub dir: PathBuf,
    pub program: Program,
    pub policy: Policy,
    pub features: Vec<String>,
    pub timeout: u64,
}
impl Config {
    pub fn from_file(path: &std::path::Path) -> Result<Self> {
        let c: Self = serde_json::from_reader(std::fs::File::open(path)?)?;
        ensure!(
            c.timeout_seconds > 0 && c.timeout_seconds <= 86400,
            "invalid timeoutSeconds"
        );
        Ok(c)
    }
    pub fn prepare(&self, spec: Input) -> Result<Launch> {
        let policy = self
            .policies
            .get(&spec.policy_ref)
            .context("unknown policyRef")?
            .clone();
        ensure!(
            policy.backends.contains(&spec.backend)
                && policy.workspaces.contains(&spec.workspace_ref),
            "policy denies backend/workspace"
        );
        let dir = self
            .workspaces
            .get(&spec.workspace_ref)
            .context("unknown workspaceRef")?;
        ensure!(dir.is_absolute(), "workspace must be absolute");
        let dir = dir.canonicalize()?;
        ensure!(dir.is_dir(), "workspace is not a directory");
        let mut program = if let Some(agent) = &spec.agent_ref {
            ensure!(
                matches!(spec.backend.as_str(), "acp-v1" | "acp-v2")
                    && policy.acp_agents.contains(agent),
                "ACP agent not permitted"
            );
            self.acp_agents
                .get(agent)
                .context("ACP agent not configured")?
        } else {
            self.backends
                .get(&spec.backend)
                .context("backend not configured")?
        }
        .clone();
        ensure!(
            spec.backend != "acp-v2" || spec.model.is_none(),
            "v2 model selection unsupported"
        );
        ensure!(
            program.command.is_absolute() && program.command.is_file(),
            "backend command must be an installed absolute file"
        );
        let available: &[&str] = match spec.backend.as_str() {
            "codex" => &[
                "approval",
                "interaction",
                "native-resume",
                "system-prompt",
                "callback-tools",
                "mcp",
                "stream",
            ],
            "dsh" => &["native-resume", "interaction"],
            "claude" => &[
                "approval",
                "native-resume",
                "system-prompt",
                "mcp",
                "stream",
            ],
            "acp-v1" => &["approval", "native-resume", "mcp", "stream"],
            #[cfg(feature = "acp-v2")]
            "acp-v2" => &["stream"],
            _ => anyhow::bail!("unsupported backend in this build"),
        };
        let features = available
            .iter()
            .filter(|f| policy.capabilities.iter().any(|s| s == **f))
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        ensure!(
            spec.required_capabilities
                .iter()
                .all(|v| features.contains(v)),
            "unsupported required capability"
        );
        ensure!(
            spec.system_prompt.is_none() || features.iter().any(|x| x == "system-prompt"),
            "system prompt unsupported"
        );
        ensure!(
            spec.native_session_id.is_none() || features.iter().any(|x| x == "native-resume"),
            "native resume unsupported"
        );
        if let Some(key) = &spec.credential_ref {
            ensure!(
                policy.credentials.contains(key),
                "credentialRef not permitted"
            );
            program.inherit_env.extend(
                self.credentials
                    .get(key)
                    .context("unknown credentialRef")?
                    .iter()
                    .cloned(),
            );
        }
        let mut names = std::collections::HashSet::new();
        for tool in &spec.tools {
            ensure!(names.insert(&tool.name), "duplicate tool");
            let t = policy.tools.get(&tool.name).context("tool not permitted")?;
            let cap = if tool.transport == "callback" {
                "callback-tools"
            } else {
                "mcp"
            };
            ensure!(
                features.iter().any(|x| x == cap),
                "tool transport unsupported"
            );
            ensure!(
                (tool.transport == "mcp") == t.mcp_server.is_some(),
                "tool transport mismatch"
            );
            if let Some(server) = &t.mcp_server {
                ensure!(
                    policy.mcp_servers.contains_key(server),
                    "missing MCP server"
                );
            }
        }
        let launch = Launch {
            spec,
            dir,
            program,
            policy,
            features,
            timeout: self.timeout_seconds,
        };
        launch.mcp()?;
        Ok(launch)
    }
}

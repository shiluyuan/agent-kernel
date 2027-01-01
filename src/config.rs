use crate::catalog::executable;
use crate::model::{ModelGateway, ModelProfile, ResolvedModel};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::BTreeMap, path::PathBuf};

mod preview;

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Config {
    pub workspaces: BTreeMap<String, PathBuf>,
    pub policies: BTreeMap<String, Policy>,
    pub backends: BTreeMap<String, Program>,
    #[serde(default)]
    pub acp_agents: BTreeMap<String, Program>,
    #[serde(default)]
    pub bridge_agents: BTreeMap<String, BridgeAgent>,
    #[serde(default)]
    pub credentials: BTreeMap<String, Vec<String>>,
    /// Provider-neutral model profiles. A profile selects a wire model and a
    /// gateway while leaving the execution harness independent.
    #[serde(default)]
    pub model_profiles: BTreeMap<String, ModelProfile>,
    /// LiteLLM or native provider gateways. Values never contain API keys.
    #[serde(default)]
    pub model_gateways: BTreeMap<String, ModelGateway>,
    #[serde(default = "default_timeout")]
    pub timeout_seconds: u64,
}
pub(crate) const EXECUTION_SECONDS: std::ops::RangeInclusive<u64> = 1..=86_400;
pub(crate) fn default_timeout() -> u64 {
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
pub struct BridgeAgent {
    pub program: Program,
    pub capabilities: Vec<String>,
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Policy {
    #[serde(default)]
    pub acp_agents: Vec<String>,
    #[serde(default)]
    pub bridge_agents: Vec<String>,
    pub backends: Vec<String>,
    pub workspaces: Vec<String>,
    #[serde(default)]
    pub capabilities: Vec<String>,
    #[serde(default)]
    pub credentials: Vec<String>,
    /// Optional allow-list for model profiles and gateways. Empty keeps
    /// backwards-compatible behavior and allows all configured entries.
    #[serde(default)]
    pub model_profiles: Vec<String>,
    #[serde(default)]
    pub model_gateways: Vec<String>,
    #[serde(default)]
    pub tools: BTreeMap<String, Tool>,
    /// Boundary metadata, admission policy and callback deadlines.
    #[serde(default)]
    pub tool_descriptors: BTreeMap<String, ToolDescriptor>,
    #[serde(default)]
    pub tool_timeout_ms: Option<u64>,
    #[serde(default)]
    pub steer_timeout_ms: Option<u64>,
    #[serde(default)]
    pub codex_sandbox: CodexSandbox,
    #[serde(default)]
    pub session_modes: Vec<String>,
    #[serde(default)]
    pub skills: BTreeMap<String, PathBuf>,
    #[serde(default)]
    pub extension_registry: Option<PathBuf>,
    #[serde(default)]
    pub mcp_servers: BTreeMap<String, Value>,
}
impl Policy {
    pub(crate) fn admit_tool(&self, name: &str, features: &[String]) -> Result<()> {
        if let Some(descriptor) = self.tool_descriptors.get(name) {
            // Embedders can construct Config directly without calling from_file.
            descriptor.validate()?;
            match descriptor.policy.as_deref() {
                Some("deny") => bail!("tool denied by policy"),
                Some("ask") => ensure!(
                    features.iter().any(|x| x == "approval"),
                    "tool requires approval capability"
                ),
                Some("allow") | None => {}
                Some(_) => bail!("invalid tool descriptor policy"),
            }
        }
        Ok(())
    }

    /// A tool may tighten a deployment's limit, never extend it.
    pub(crate) fn callback_timeout_ms(&self, name: &str) -> Option<u64> {
        self.tool_descriptors
            .get(name)
            .and_then(|descriptor| descriptor.timeout_ms)
            .into_iter()
            .chain(self.tool_timeout_ms)
            .min()
    }
}
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Tool {
    pub description: String,
    pub input_schema: Value,
    #[serde(default)]
    pub mcp_server: Option<String>,
}
/// Describes a tool boundary without containing commands, credentials, or
/// implementation details. Existing policies may omit it during migration.
#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ToolDescriptor {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub side_effects: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub approval: Option<String>,
    /// Runtime admission policy for the selected tool. Omitted keeps the
    /// backwards-compatible allow behavior for existing configurations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub policy: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner: Option<String>,
}
impl ToolDescriptor {
    pub fn validate(&self) -> Result<()> {
        if let Some(kind) = &self.kind {
            ensure!(
                matches!(
                    kind.as_str(),
                    "native" | "callback" | "mcp" | "skill" | "filesystem"
                ),
                "invalid tool descriptor kind"
            );
        }
        if let Some(effects) = &self.side_effects {
            ensure!(
                !effects.is_empty() && effects.len() <= 4,
                "invalid tool descriptor sideEffects"
            );
            let mut seen = std::collections::BTreeSet::new();
            for effect in effects {
                ensure!(
                    matches!(
                        effect.as_str(),
                        "read" | "write" | "network" | "process" | "unknown"
                    ) && seen.insert(effect),
                    "invalid tool descriptor side effect"
                );
            }
        }
        if let Some(approval) = &self.approval {
            ensure!(
                matches!(approval.as_str(), "never" | "once" | "always"),
                "invalid tool descriptor approval"
            );
        }
        if let Some(policy) = &self.policy {
            ensure!(
                matches!(policy.as_str(), "allow" | "ask" | "deny"),
                "invalid tool descriptor policy"
            );
        }
        if let Some(sandbox) = &self.sandbox {
            ensure!(
                matches!(
                    sandbox.as_str(),
                    "read-only" | "workspace-write" | "isolated"
                ),
                "invalid tool descriptor sandbox"
            );
        }
        if let Some(timeout) = self.timeout_ms {
            ensure!(
                (1..=86_400_000).contains(&timeout),
                "invalid tool descriptor timeoutMs"
            );
        }
        if let Some(idempotency) = &self.idempotency {
            ensure!(
                matches!(idempotency.as_str(), "none" | "request" | "business"),
                "invalid tool descriptor idempotency"
            );
        }
        for (name, value) in [("version", &self.version), ("owner", &self.owner)] {
            if let Some(value) = value {
                ensure!(
                    !value.trim().is_empty() && value.len() <= 256,
                    "invalid tool descriptor {name}"
                );
            }
        }
        Ok(())
    }
}
#[derive(Clone, Default, Deserialize, serde::Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CodexSandbox {
    #[default]
    ReadOnly,
    WorkspaceWrite,
}
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    pub execution_id: String,
    pub epoch: String,
    pub session_id: String,
    pub run_id: String,
    /// v1 compatibility alias for `harnessId`. New callers should prefer
    /// `harnessId`; the admission boundary normalizes both to one identity.
    #[serde(default)]
    pub backend: String,
    #[serde(default)]
    pub harness_id: Option<String>,
    #[serde(default)]
    pub transport_id: Option<String>,
    pub agent_ref: Option<String>,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub input: String,
    pub required_capabilities: Vec<String>,
    pub model: Option<String>,
    /// Logical model profile reference. `model` remains the backwards
    /// compatible wire-model fallback when this is omitted.
    pub model_ref: Option<String>,
    /// Explicit gateway/provider reference, overriding the selected profile's
    /// gateway when policy permits it.
    pub provider_ref: Option<String>,
    /// Provider identity may be supplied independently from the configured
    /// gateway key. The gateway is resolved by its declared provider ID.
    #[serde(default)]
    pub provider_id: Option<String>,
    /// Provider-neutral thinking budget. The selected model gateway maps this
    /// to the harness/provider request field.
    pub reasoning_effort: Option<String>,
    pub mode_id: Option<String>,
    pub system_prompt: Option<String>,
    pub native_session_id: Option<String>,
    pub credential_ref: Option<String>,
    #[serde(default)]
    pub tools: Vec<ToolBinding>,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub extensions: Option<Vec<String>>,
    pub bot_ref: Option<String>,
    #[serde(default)]
    pub prompt_values: BTreeMap<String, BTreeMap<String, String>>,
    pub extension_revision: Option<u64>,
    #[serde(default)]
    pub history: Vec<HistoryMessage>,
    /// Optional portable snapshot supplied by an authenticated host.
    #[serde(default)]
    pub context_plan: Option<crate::context::ContextPlan>,
    #[serde(default)]
    pub attachments: Vec<crate::attachments::Attachment>,
}
#[derive(Clone, Deserialize, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryMessage {
    pub role: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_id: Option<String>,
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
    pub model: Option<ResolvedModel>,
    pub policy: Policy,
    pub features: Vec<String>,
    pub timeout: u64,
    pub skills: Vec<(String, PathBuf)>,
    pub relay: Option<crate::relay::Endpoint>,
    pub(crate) registry_revision: Option<u64>,
    pub context_report: Option<crate::context::ContextReport>,
    /// Only these stable, non-secret partition keys may enter a warm profile.
    pub(crate) context_binding: Option<(String, String)>,
}
impl Config {
    pub fn from_file(path: &std::path::Path) -> Result<Self> {
        Self::from_reader(std::fs::File::open(path)?)
    }

    /// Validate the exact bytes the Host used to fingerprint a deployment.
    pub fn from_reader(reader: impl std::io::Read) -> Result<Self> {
        let c: Self = serde_json::from_reader(reader)?;
        ensure!(
            EXECUTION_SECONDS.contains(&c.timeout_seconds),
            "invalid timeoutSeconds"
        );
        for policy in c.policies.values() {
            for (name, descriptor) in &policy.tool_descriptors {
                ensure!(
                    policy.tools.contains_key(name),
                    "tool descriptor references unknown tool"
                );
                descriptor.validate()?;
            }
        }
        Ok(c)
    }
    pub fn prepare(&self, spec: Input) -> Result<Launch> {
        let (mut launch, extensions) = self.admit(spec)?;
        // Only a real start may read the API key or reserve a relay socket.
        if let Some(source) = launch.model.as_ref().and_then(|m| m.api_key_env.as_ref())
            && let Some(target) = crate::harness::model_api_key_env(&launch.spec.backend)?
            && let Ok(value) = std::env::var(source)
        {
            launch.program.env.insert(target.into(), value);
        }
        if !extensions.relay.is_empty() {
            let endpoint = crate::relay::Endpoint::new(extensions.relay)?;
            launch.policy.mcp_servers.insert(
                crate::extensions::HOST_SERVER.into(),
                endpoint.descriptor()?,
            );
            launch.relay = Some(endpoint);
        }
        Ok(launch)
    }

    fn admit(&self, mut spec: Input) -> Result<(Launch, crate::extensions::Resolution)> {
        if let Some(harness_id) = spec.harness_id.take() {
            ensure!(!harness_id.trim().is_empty(), "harnessId is empty");
            ensure!(
                spec.backend.is_empty() || spec.backend == harness_id,
                "backend and harnessId conflict"
            );
            spec.backend = harness_id;
        }
        ensure!(!spec.backend.trim().is_empty(), "missing harnessId");
        if let Some(transport_id) = &spec.transport_id {
            ensure!(
                crate::harness::transport_id(&spec.backend)? == transport_id,
                "transportId is incompatible with the selected harness"
            );
        }
        let mut policy = self
            .policies
            .get(&spec.policy_ref)
            .context("unknown policyRef")?
            .clone();
        ensure!(
            policy.backends.contains(&spec.backend)
                && policy.workspaces.contains(&spec.workspace_ref),
            "policy denies backend/workspace"
        );
        for ms in [policy.tool_timeout_ms, policy.steer_timeout_ms]
            .into_iter()
            .flatten()
        {
            ensure!((1..=86400000).contains(&ms), "invalid request timeout");
        }
        let dir = self
            .workspaces
            .get(&spec.workspace_ref)
            .context("unknown workspaceRef")?;
        ensure!(dir.is_absolute(), "workspace must be absolute");
        let dir = dir.canonicalize()?;
        ensure!(dir.is_dir(), "workspace is not a directory");
        let program_source = crate::harness::program_source(&spec.backend)?;
        let bridge = if matches!(program_source, crate::harness::ProgramSource::BridgeAgent) {
            let name = spec
                .agent_ref
                .as_ref()
                .context("harness requires agentRef")?;
            ensure!(
                policy.bridge_agents.contains(name),
                "bridge agent not permitted"
            );
            Some(
                self.bridge_agents
                    .get(name)
                    .context("bridge agent not configured")?,
            )
        } else {
            None
        };
        let mut program = if let Some(bridge) = bridge {
            &bridge.program
        } else if let Some(agent) = &spec.agent_ref {
            ensure!(
                matches!(program_source, crate::harness::ProgramSource::AcpAgent)
                    && policy.acp_agents.contains(agent),
                "harness agent not permitted"
            );
            self.acp_agents
                .get(agent)
                .context("ACP agent not configured")?
        } else {
            ensure!(
                matches!(
                    program_source,
                    crate::harness::ProgramSource::Backend
                        | crate::harness::ProgramSource::AcpAgent
                ),
                "harness requires agentRef"
            );
            self.backends
                .get(&spec.backend)
                .context("backend not configured")?
        }
        .clone();
        if spec.provider_ref.is_none()
            && let Some(provider_id) = &spec.provider_id
        {
            let matches = self
                .model_gateways
                .iter()
                .filter(|(_, gateway)| gateway.provider.as_deref() == Some(provider_id.as_str()))
                .map(|(name, _)| name.clone())
                .collect::<Vec<_>>();
            ensure!(
                matches.len() == 1,
                "providerId must resolve to one model gateway"
            );
            spec.provider_ref = matches.into_iter().next();
        }
        let model = crate::model::resolve(
            &self.model_profiles,
            &self.model_gateways,
            spec.model_ref.as_deref(),
            spec.provider_ref.as_deref(),
            spec.model.as_deref(),
            spec.reasoning_effort.as_deref(),
        )?;
        if let Some(provider_id) = &spec.provider_id {
            ensure!(
                model.as_ref().and_then(|route| route.provider.as_deref())
                    == Some(provider_id.as_str()),
                "providerId does not match the selected model gateway"
            );
        }
        // Legacy "model" also resolves configured profile names. Apply the
        // same allow-list regardless of how the profile was selected.
        if let Some(model_ref) = spec.model_ref.as_ref().or_else(|| {
            spec.model
                .as_ref()
                .filter(|key| self.model_profiles.contains_key(*key))
        }) {
            ensure!(
                policy.model_profiles.is_empty() || policy.model_profiles.contains(model_ref),
                "model profile not permitted"
            );
        }
        if let Some(provider_ref) = &spec.provider_ref {
            ensure!(
                policy.model_gateways.is_empty() || policy.model_gateways.contains(provider_ref),
                "model gateway not permitted"
            );
        }
        if let Some(route) = &model {
            if let Some(gateway_name) = &route.gateway {
                ensure!(
                    policy.model_gateways.is_empty()
                        || policy.model_gateways.contains(gateway_name),
                    "model gateway not permitted"
                );
                let gateway = self
                    .model_gateways
                    .get(gateway_name)
                    .context("unknown model gateway")?;
                ensure!(
                    crate::harness::model_gateway_compatible(&spec.backend, &gateway.protocol),
                    "model gateway protocol is incompatible with the selected harness"
                );
                if let Some(credential) = &gateway.credential_ref {
                    ensure!(
                        policy.credentials.contains(credential),
                        "model gateway credentialRef not permitted"
                    );
                    if let Some(names) = self.credentials.get(credential) {
                        program.inherit_env.extend(names.iter().cloned());
                    }
                }
                crate::harness::configure_model_gateway(&spec.backend, gateway, &mut program)?;
            }
            // A legacy model alias can select a different profile or gateway
            // while resolving to the same wire model. Retain both identities
            // for guarded continuation without changing legacy executions.
            if spec.context_plan.is_some() {
                if self.model_profiles.contains_key(&route.requested) {
                    spec.model_ref = Some(route.requested.clone());
                }
                spec.provider_ref.clone_from(&route.gateway);
            }
            spec.model = Some(route.model.clone());
            spec.reasoning_effort = route.reasoning_effort.clone();
        }
        ensure!(
            crate::harness::supports_model_selection(&spec.backend)? || spec.model.is_none(),
            "model selection unsupported by harness"
        );
        ensure!(
            executable(&program.command),
            "backend command must be an installed executable at an absolute path"
        );
        let available = Self::backend_features(&spec.backend);
        ensure!(!available.is_empty(), "unsupported backend in this build");
        let mut features = Self::allowed_features(&policy, &spec.backend);
        if let Some(bridge) = bridge {
            features.retain(|f| bridge.capabilities.contains(f));
        }
        if let Some(mode) = &spec.mode_id {
            ensure!(
                crate::harness::supports_mode(&spec.backend, mode)?
                    && features.iter().any(|f| f == "session-options"),
                "session mode unsupported"
            );
            ensure!(
                policy.session_modes.contains(mode),
                "session mode not permitted"
            );
        }
        crate::attachments::validate(&spec.attachments)?;
        ensure!(
            !spec.attachments.iter().any(|a| a.image().is_some())
                || features.iter().any(|c| c == "image-input"),
            "image input unsupported"
        );
        ensure!(
            spec.attachments.is_empty()
                || crate::harness::supports_structured_attachments(&spec.backend)?,
            "structured attachments unsupported by harness"
        );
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
        let mut extensions = crate::extensions::Resolution::default();
        let mut registry_revision = None;
        if spec.bot_ref.is_some()
            || spec.extensions.as_ref().is_some_and(|ids| !ids.is_empty())
            || spec.extension_revision.is_some()
            || !spec.prompt_values.is_empty()
        {
            let registry = self
                .extension_policy(&spec.policy_ref, &spec.workspace_ref)?
                .extension_registry
                .as_ref()
                .unwrap();
            let scope =
                crate::extension_store::read(registry, &spec.policy_ref, &spec.workspace_ref)?;
            let selected = spec.extensions.get_or_insert_with(|| {
                spec.bot_ref
                    .as_ref()
                    .map(|bot| scope.defaults(bot).to_vec())
                    .unwrap_or_default()
            });
            ensure!(
                spec.prompt_values.keys().all(|id| selected.contains(id)),
                "prompt_not_selected"
            );
            if !selected.is_empty() {
                registry_revision = Some(scope.revision);
            }
            extensions = crate::extensions::resolve(scope, &mut spec, &mut policy, &features)?;
        }
        extensions.plan_relay(&mut spec, &mut policy, &features)?;
        let mut names = std::collections::HashSet::new();
        for tool in &spec.tools {
            ensure!(names.insert(&tool.name), "duplicate tool");
            let t = policy.tools.get(&tool.name).context("tool not permitted")?;
            policy.admit_tool(&tool.name, &features)?;
            let cap = match tool.transport.as_str() {
                "callback" => "callback-tools",
                "mcp" => "mcp",
                _ => bail!("tool transport unsupported"),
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
        ensure!(
            spec.skills.is_empty() || features.iter().any(|f| f == "skills"),
            "skills unsupported"
        );
        let mut skills = Vec::new();
        for name in &spec.skills {
            let path = policy.skills.get(name).context("skill not permitted")?;
            ensure!(
                path.is_absolute() && path.file_name().is_some_and(|f| f == "SKILL.md"),
                "skill must be an absolute SKILL.md file"
            );
            let canonical = path.canonicalize()?;
            ensure!(
                canonical == *path && canonical.is_file(),
                "skill must be a canonical regular file"
            );
            skills.push((name.clone(), canonical));
        }
        let context_binding = spec
            .context_plan
            .as_ref()
            .map(|plan| (plan.actor_id.clone(), plan.binding_revision.clone()));
        let context_report = crate::context::prepare(&mut spec, &features, registry_revision)?;
        if !spec.history.is_empty() {
            ensure!(
                spec.native_session_id.is_none(),
                "choose native resume or supplied history"
            );
            let history = serde_json::to_string(&spec.history)?;
            ensure!(
                history.len() <= crate::policy::context::HISTORY_BYTES,
                "host history exceeds 256 KiB"
            );
            // This is user-role context, never elevated to developer instructions.
            spec.input = crate::context::render(&history, &spec.input);
        }
        let launch = Launch {
            context_binding,
            context_report,
            skills,
            relay: None,
            registry_revision,
            spec,
            dir,
            program,
            model,
            policy,
            features,
            timeout: self.timeout_seconds,
        };
        launch.mcp()?;
        Ok((launch, extensions))
    }
}

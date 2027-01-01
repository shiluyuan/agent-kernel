//! Executable Harness Adapter registry.
//!
//! The registry is the only place where the legacy `backend` compatibility
//! names are resolved to a concrete protocol runner. Process management and
//! runtime pooling consume the adapter boundary below and never dispatch on a
//! vendor name themselves.

use anyhow::{Result, bail};
use serde_json::{Value, json};
use std::future::Future;
use std::pin::Pin;
use tokio::{
    process::Command,
    sync::{mpsc, watch},
};

use crate::{config::Launch, native::Native, process::Pipes, session::Session};

pub(crate) type AdapterResult = Result<&'static str>;
pub(crate) type AdapterFuture<'a> = Pin<Box<dyn Future<Output = AdapterResult> + Send + 'a>>;

/// Configuration and health-probe behavior owned by an adapter. These enums
/// keep the host configuration and probe code independent from compatibility
/// backend names. Adding a Harness should only add a descriptor and adapter
/// implementation here.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ProgramSource {
    Backend,
    BridgeAgent,
    AcpAgent,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ProbeKind {
    Codex,
    Sdk,
    AcpV1,
    AcpV2,
}

/// Wire-level MCP differences are adapter metadata. Core config code consumes
/// this shape without branching on a Harness name.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct McpBehavior {
    pub requires_complete_exports: bool,
    pub env_as_pairs: bool,
    pub headers_as_pairs: bool,
    pub include_stdio_type: bool,
    pub http_headers_key: bool,
    pub enabled_tools_key: bool,
    pub supports_sse: bool,
    pub requires_approval: bool,
    pub supports_host_mcp: bool,
}

/// Runtime-only adapter metadata. Public identity and capabilities live in the
/// shared decision-layer `DriverDescriptor`; this wrapper adds only execution
/// transport details that the WASM decision crate must not depend on.
#[derive(Clone, Copy, Debug)]
pub(crate) struct AdapterDescriptor {
    pub driver: &'static crate::decisions::assembly::DriverDescriptor,
    pub gateway_protocols: &'static [&'static str],
    pub gateway_base_url_env: Option<&'static str>,
    pub gateway_api_key_env: Option<&'static str>,
    pub program_source: ProgramSource,
    pub probe_kind: ProbeKind,
    pub mode_capabilities: &'static [&'static str],
    pub model_selection: bool,
    pub structured_attachments: bool,
    pub requires_bridge_version: bool,
    pub mcp: McpBehavior,
}

impl AdapterDescriptor {
    pub(crate) fn harness_id(&self) -> &'static str {
        self.driver.backend
    }
    pub(crate) fn backend(&self) -> &'static str {
        self.driver.backend
    }
    pub(crate) fn transport_id(&self) -> &'static str {
        self.driver.transport()
    }
    pub(crate) fn session_strategy(&self) -> &'static str {
        self.driver.session_strategy
    }
    pub(crate) fn resume_mode(&self) -> &'static str {
        self.driver.resume
    }
    pub(crate) fn capabilities(&self) -> Vec<&'static str> {
        self.driver.descriptor_capabilities()
    }
    pub(crate) fn model_protocols(&self) -> &'static [&'static str] {
        self.driver.model_protocols()
    }
    pub(crate) fn health_probe(&self) -> &'static str {
        self.driver.health_probe()
    }
    pub(crate) fn sandbox_requirements(&self) -> &'static [&'static str] {
        self.driver.sandbox_requirements()
    }
    pub(crate) fn accepts_gateway_protocol(&self, protocol: &str) -> bool {
        self.gateway_protocols.contains(&protocol)
    }

    pub(crate) fn supports_mode(&self, _mode: &str) -> bool {
        // `mode` is a policy-selected identifier whose values are deployment
        // data. The adapter advertises the mode *family* it can negotiate,
        // while the policy remains responsible for allowing the identifier.
        self.mode_capabilities.contains(&"session-options")
    }
}

/// Runtime execution adapter for one Harness family. The existing protocol
/// implementations remain unchanged behind this boundary while migration is
/// in progress.
pub(crate) trait RuntimeAdapter: Sync {
    fn backend(&self) -> &'static str;
    fn descriptor(&self) -> &'static AdapterDescriptor;
    fn session_strategy(&self) -> &'static str;
    fn steering_requires_ephemeral(&self) -> bool {
        false
    }
    fn has_steering_grant(&self, launch: &Launch) -> bool {
        let _ = launch;
        false
    }
    /// Whether the generic runtime capability event is meaningful for this
    /// adapter. ACP publishes its own handshake capabilities and therefore
    /// opts out of the generic projection.
    fn publishes_capabilities(&self) -> bool {
        true
    }
    fn configure_process(&self, launch: &Launch, command: &mut Command, pooled: bool);
    fn run_direct<'a>(&'a self, session: &'a Session, pipes: Pipes) -> AdapterFuture<'a>;
    fn run_pooled<'a>(&'a self, session: &'a Session, rpc: Native) -> AdapterFuture<'a>;
    fn serve_pooled(
        &self,
        rpc: Native,
        commands: mpsc::Receiver<crate::runtime::Command>,
        retired: watch::Sender<bool>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>>;
}

pub(crate) struct AdapterRegistration {
    pub descriptor: &'static AdapterDescriptor,
    pub factory: fn() -> &'static dyn RuntimeAdapter,
}

pub(crate) struct AdapterRegistry {
    registrations: &'static [AdapterRegistration],
}

impl AdapterRegistry {
    pub(crate) const fn new(registrations: &'static [AdapterRegistration]) -> Self {
        Self { registrations }
    }

    pub(crate) fn resolve(&self, backend: &str) -> Result<&'static dyn RuntimeAdapter> {
        let registration = self
            .registrations
            .iter()
            .find(|item| {
                item.descriptor.backend() == backend || item.descriptor.harness_id() == backend
            })
            .ok_or_else(|| anyhow::anyhow!("unsupported harness adapter: {backend}"))?;
        let adapter = (registration.factory)();
        if adapter.backend() != registration.descriptor.backend()
            || adapter.descriptor().harness_id() != registration.descriptor.harness_id()
        {
            bail!("harness adapter registration mismatch: {backend}");
        }
        Ok(adapter)
    }

    #[allow(dead_code)]
    pub(crate) fn descriptors(&self) -> impl Iterator<Item = &'static AdapterDescriptor> + '_ {
        self.registrations.iter().map(|item| item.descriptor)
    }

    #[cfg(test)]
    pub(crate) fn backends(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.registrations
            .iter()
            .map(|item| item.descriptor.backend())
    }
}

struct CodexAdapter;
// Claude, DSH and the legacy bridge share the SDK transport, but remain
// distinct adapter types. This keeps their descriptor, projection and
// steering rules independently evolvable at the registry boundary.
struct ClaudeAdapter;
struct DshAdapter;
struct BridgeAdapter;
struct AcpV1Adapter;
#[cfg(feature = "acp-v2")]
struct AcpV2Adapter;

static CODEX: CodexAdapter = CodexAdapter;
static CLAUDE: ClaudeAdapter = ClaudeAdapter;
static DSH: DshAdapter = DshAdapter;
static BRIDGE: BridgeAdapter = BridgeAdapter;
static ACP_V1: AcpV1Adapter = AcpV1Adapter;
#[cfg(feature = "acp-v2")]
static ACP_V2: AcpV2Adapter = AcpV2Adapter;

static CODEX_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[0],
    gateway_protocols: &["openai-responses"],
    gateway_base_url_env: Some("OPENAI_BASE_URL"),
    gateway_api_key_env: Some("OPENAI_API_KEY"),
    program_source: ProgramSource::Backend,
    probe_kind: ProbeKind::Codex,
    mode_capabilities: &[],
    model_selection: true,
    structured_attachments: true,
    requires_bridge_version: false,
    mcp: McpBehavior {
        requires_complete_exports: false,
        env_as_pairs: false,
        headers_as_pairs: false,
        include_stdio_type: false,
        http_headers_key: true,
        enabled_tools_key: true,
        supports_sse: false,
        requires_approval: false,
        supports_host_mcp: false,
    },
};
static CLAUDE_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[1],
    gateway_protocols: &["anthropic-messages"],
    gateway_base_url_env: Some("ANTHROPIC_BASE_URL"),
    gateway_api_key_env: Some("ANTHROPIC_API_KEY"),
    program_source: ProgramSource::Backend,
    probe_kind: ProbeKind::Sdk,
    mode_capabilities: &[],
    model_selection: true,
    structured_attachments: true,
    requires_bridge_version: true,
    mcp: McpBehavior {
        requires_complete_exports: false,
        env_as_pairs: false,
        headers_as_pairs: false,
        include_stdio_type: true,
        http_headers_key: false,
        enabled_tools_key: false,
        supports_sse: true,
        requires_approval: true,
        supports_host_mcp: true,
    },
};
static DSH_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[2],
    gateway_protocols: &["openai-responses"],
    gateway_base_url_env: Some("DSH_OPENAI_BASE_URL"),
    gateway_api_key_env: Some("DSH_OPENAI_API_KEY"),
    program_source: ProgramSource::Backend,
    probe_kind: ProbeKind::Sdk,
    mode_capabilities: &[],
    model_selection: true,
    structured_attachments: true,
    requires_bridge_version: true,
    mcp: McpBehavior {
        requires_complete_exports: false,
        env_as_pairs: false,
        headers_as_pairs: false,
        include_stdio_type: false,
        http_headers_key: false,
        enabled_tools_key: false,
        supports_sse: true,
        requires_approval: false,
        supports_host_mcp: false,
    },
};
static BRIDGE_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[5],
    gateway_protocols: &["openai-responses", "openai-chat", "anthropic-messages"],
    gateway_base_url_env: None,
    gateway_api_key_env: None,
    program_source: ProgramSource::BridgeAgent,
    probe_kind: ProbeKind::Sdk,
    mode_capabilities: &[],
    model_selection: true,
    structured_attachments: true,
    requires_bridge_version: true,
    mcp: McpBehavior {
        requires_complete_exports: false,
        env_as_pairs: false,
        headers_as_pairs: false,
        include_stdio_type: false,
        http_headers_key: false,
        enabled_tools_key: false,
        supports_sse: true,
        requires_approval: false,
        supports_host_mcp: false,
    },
};
static ACP_V1_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[3],
    gateway_protocols: &["acp"],
    gateway_base_url_env: None,
    gateway_api_key_env: None,
    program_source: ProgramSource::AcpAgent,
    probe_kind: ProbeKind::AcpV1,
    mode_capabilities: &["session-options"],
    model_selection: true,
    structured_attachments: true,
    requires_bridge_version: false,
    mcp: McpBehavior {
        requires_complete_exports: true,
        env_as_pairs: true,
        headers_as_pairs: true,
        include_stdio_type: false,
        http_headers_key: false,
        enabled_tools_key: false,
        supports_sse: true,
        requires_approval: false,
        supports_host_mcp: true,
    },
};
#[cfg(feature = "acp-v2")]
static ACP_V2_DESCRIPTOR: AdapterDescriptor = AdapterDescriptor {
    driver: &crate::decisions::assembly::DRIVERS[4],
    gateway_protocols: &["acp"],
    gateway_base_url_env: None,
    gateway_api_key_env: None,
    program_source: ProgramSource::AcpAgent,
    probe_kind: ProbeKind::AcpV2,
    mode_capabilities: &[],
    model_selection: false,
    structured_attachments: false,
    requires_bridge_version: false,
    mcp: McpBehavior {
        requires_complete_exports: true,
        env_as_pairs: true,
        headers_as_pairs: true,
        include_stdio_type: false,
        http_headers_key: false,
        enabled_tools_key: false,
        supports_sse: true,
        requires_approval: false,
        supports_host_mcp: true,
    },
};

fn codex() -> &'static dyn RuntimeAdapter {
    &CODEX
}
fn claude() -> &'static dyn RuntimeAdapter {
    &CLAUDE
}
fn dsh() -> &'static dyn RuntimeAdapter {
    &DSH
}
fn bridge() -> &'static dyn RuntimeAdapter {
    &BRIDGE
}
fn acp_v1() -> &'static dyn RuntimeAdapter {
    &ACP_V1
}
#[cfg(feature = "acp-v2")]
fn acp_v2() -> &'static dyn RuntimeAdapter {
    &ACP_V2
}

static REGISTRATIONS: &[AdapterRegistration] = &[
    AdapterRegistration {
        descriptor: &CODEX_DESCRIPTOR,
        factory: codex,
    },
    AdapterRegistration {
        descriptor: &CLAUDE_DESCRIPTOR,
        factory: claude,
    },
    AdapterRegistration {
        descriptor: &DSH_DESCRIPTOR,
        factory: dsh,
    },
    AdapterRegistration {
        descriptor: &ACP_V1_DESCRIPTOR,
        factory: acp_v1,
    },
    #[cfg(feature = "acp-v2")]
    AdapterRegistration {
        descriptor: &ACP_V2_DESCRIPTOR,
        factory: acp_v2,
    },
    AdapterRegistration {
        descriptor: &BRIDGE_DESCRIPTOR,
        factory: bridge,
    },
];

static REGISTRY: AdapterRegistry = AdapterRegistry::new(REGISTRATIONS);

#[cfg(test)]
fn registry() -> &'static AdapterRegistry {
    &REGISTRY
}

pub(crate) fn resolve(backend: &str) -> Result<&'static dyn RuntimeAdapter> {
    REGISTRY.resolve(backend)
}

pub(crate) fn session_strategy(backend: &str) -> Result<&'static str> {
    Ok(resolve(backend)?.session_strategy())
}

pub(crate) fn steering_requires_ephemeral(backend: &str) -> Result<bool> {
    Ok(resolve(backend)?.steering_requires_ephemeral())
}

pub(crate) fn has_steering_grant(launch: &Launch) -> Result<bool> {
    Ok(resolve(&launch.spec.backend)?.has_steering_grant(launch))
}

pub(crate) fn descriptors() -> impl Iterator<Item = &'static AdapterDescriptor> {
    REGISTRY.descriptors()
}

pub(crate) fn descriptor_values() -> Vec<Value> {
    descriptors()
        .map(|descriptor| {
            json!({
                "harnessId": descriptor.harness_id(),
                "transportId": descriptor.transport_id(),
                "transport": descriptor.transport_id(),
                "version": 1,
                "sessionStrategy": descriptor.session_strategy(),
                "resumeMode": descriptor.resume_mode(),
                "capabilities": descriptor.capabilities(),
                "modelProtocols": descriptor.model_protocols(),
                "healthProbe": descriptor.health_probe(),
                "testedVersions": Vec::<String>::new(),
                "sandboxRequirements": descriptor.sandbox_requirements(),
                "backend": descriptor.backend(),
                "resume": descriptor.resume_mode(),
            })
        })
        .collect()
}

pub(crate) fn model_gateway_compatible(backend: &str, protocol: &str) -> bool {
    resolve(backend)
        .map(|adapter| adapter.descriptor().accepts_gateway_protocol(protocol))
        .unwrap_or(false)
}

pub(crate) fn configure_model_gateway(
    backend: &str,
    gateway: &crate::model::ModelGateway,
    program: &mut crate::config::Program,
) -> Result<()> {
    let descriptor = resolve(backend)?.descriptor();
    if !descriptor.accepts_gateway_protocol(&gateway.protocol) {
        bail!(
            "model gateway protocol {} is incompatible with harness {}",
            gateway.protocol,
            descriptor.harness_id()
        );
    }
    for (key, value) in &gateway.env {
        program.env.insert(key.clone(), value.clone());
    }
    program.env.insert(
        "AGENT_KERNEL_MODEL_GATEWAY_URL".into(),
        gateway.base_url.clone(),
    );
    program.env.insert(
        "AGENT_KERNEL_MODEL_PROTOCOL".into(),
        gateway.protocol.clone(),
    );
    if let Some(provider) = &gateway.provider {
        program
            .env
            .insert("AGENT_KERNEL_MODEL_PROVIDER".into(), provider.clone());
    }
    if let Some(source) = &gateway.api_key_env {
        program
            .env
            .insert("AGENT_KERNEL_MODEL_API_KEY_ENV".into(), source.clone());
    }
    if let Some(target) = descriptor.gateway_base_url_env {
        program.env.insert(target.into(), gateway.base_url.clone());
    }
    program
        .inherit_env
        .extend(gateway.inherit_env.iter().cloned());
    program.inherit_env.sort();
    program.inherit_env.dedup();
    Ok(())
}

pub(crate) fn model_api_key_env(backend: &str) -> Result<Option<&'static str>> {
    Ok(resolve(backend)?.descriptor().gateway_api_key_env)
}

pub(crate) fn program_source(backend: &str) -> Result<ProgramSource> {
    Ok(resolve(backend)?.descriptor().program_source)
}

pub(crate) fn probe_kind(backend: &str) -> Result<ProbeKind> {
    Ok(resolve(backend)?.descriptor().probe_kind)
}

pub(crate) fn supports_mode(backend: &str, mode: &str) -> Result<bool> {
    Ok(resolve(backend)?.descriptor().supports_mode(mode))
}

pub(crate) fn supports_model_selection(backend: &str) -> Result<bool> {
    Ok(resolve(backend)?.descriptor().model_selection)
}

pub(crate) fn supports_structured_attachments(backend: &str) -> Result<bool> {
    Ok(resolve(backend)?.descriptor().structured_attachments)
}

pub(crate) fn requires_bridge_version(backend: &str) -> Result<bool> {
    Ok(resolve(backend)?.descriptor().requires_bridge_version)
}

pub(crate) fn mcp_behavior(backend: &str) -> Result<McpBehavior> {
    Ok(resolve(backend)?.descriptor().mcp)
}

impl RuntimeAdapter for CodexAdapter {
    fn backend(&self) -> &'static str {
        "codex"
    }

    fn descriptor(&self) -> &'static AdapterDescriptor {
        &CODEX_DESCRIPTOR
    }

    fn session_strategy(&self) -> &'static str {
        "shared"
    }

    fn configure_process(&self, _launch: &Launch, _command: &mut Command, _pooled: bool) {}

    fn run_direct<'a>(&'a self, session: &'a Session, pipes: Pipes) -> AdapterFuture<'a> {
        Box::pin(async move {
            crate::harness::codex::run(&crate::driver::Connection::new(session), Native::new(pipes))
                .await
        })
    }

    fn run_pooled<'a>(&'a self, session: &'a Session, rpc: Native) -> AdapterFuture<'a> {
        Box::pin(async move {
            crate::harness::codex::run(&crate::driver::Connection::new(session), rpc).await
        })
    }

    fn serve_pooled(
        &self,
        rpc: Native,
        commands: mpsc::Receiver<crate::runtime::Command>,
        retired: watch::Sender<bool>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>> {
        Box::pin(crate::harness::codex::serve(rpc, commands, retired))
    }
}

macro_rules! impl_sdk_adapter {
    ($type:ty, $backend:literal, $descriptor:ident, $strategy:literal, $steering:expr, $projection:expr) => {
        impl RuntimeAdapter for $type {
            fn backend(&self) -> &'static str {
                $backend
            }

            fn descriptor(&self) -> &'static AdapterDescriptor {
                &$descriptor
            }

            fn session_strategy(&self) -> &'static str {
                $strategy
            }

            fn steering_requires_ephemeral(&self) -> bool {
                $steering
            }

            fn has_steering_grant(&self, launch: &Launch) -> bool {
                if !$steering {
                    return false;
                }
                [
                    "AGENT_KERNEL_DSH_STEER_PORT",
                    "AGENT_KERNEL_DSH_STEER_TOKEN",
                ]
                .iter()
                .any(|key| {
                    launch.program.env.contains_key(*key)
                        || launch.program.inherit_env.iter().any(|value| value == key)
                })
            }

            fn configure_process(&self, _launch: &Launch, command: &mut Command, pooled: bool) {
                command.env_remove("AGENT_KERNEL_RUNTIME_POOL");
                if pooled {
                    command.env("AGENT_KERNEL_RUNTIME_POOL", "1");
                }
            }

            fn run_direct<'a>(&'a self, session: &'a Session, pipes: Pipes) -> AdapterFuture<'a> {
                let projection = $projection;
                Box::pin(async move {
                    crate::bridge::run(session, Native::new(pipes), projection).await
                })
            }

            fn run_pooled<'a>(&'a self, session: &'a Session, rpc: Native) -> AdapterFuture<'a> {
                let projection = $projection;
                Box::pin(async move { crate::bridge::run(session, rpc, projection).await })
            }

            fn serve_pooled(
                &self,
                rpc: Native,
                commands: mpsc::Receiver<crate::runtime::Command>,
                retired: watch::Sender<bool>,
            ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>> {
                Box::pin(crate::harness_sdk::serve(rpc, commands, retired))
            }
        }
    };
}

impl_sdk_adapter!(
    ClaudeAdapter,
    "claude",
    CLAUDE_DESCRIPTOR,
    "session",
    false,
    crate::harness_sdk::Projection::claude()
);
impl_sdk_adapter!(
    DshAdapter,
    "dsh",
    DSH_DESCRIPTOR,
    "shared",
    true,
    crate::harness_sdk::Projection::dsh()
);
impl_sdk_adapter!(
    BridgeAdapter,
    "bridge-v1",
    BRIDGE_DESCRIPTOR,
    "ephemeral",
    false,
    crate::harness_sdk::Projection::generic(true)
);

impl RuntimeAdapter for AcpV1Adapter {
    fn backend(&self) -> &'static str {
        "acp-v1"
    }

    fn descriptor(&self) -> &'static AdapterDescriptor {
        &ACP_V1_DESCRIPTOR
    }

    fn session_strategy(&self) -> &'static str {
        "ephemeral"
    }

    fn publishes_capabilities(&self) -> bool {
        false
    }

    fn configure_process(&self, _launch: &Launch, _command: &mut Command, _pooled: bool) {}

    fn run_direct<'a>(&'a self, session: &'a Session, pipes: Pipes) -> AdapterFuture<'a> {
        Box::pin(async move { crate::harness::acp::run(session, pipes).await })
    }

    fn run_pooled<'a>(&'a self, _session: &'a Session, _rpc: Native) -> AdapterFuture<'a> {
        Box::pin(async { bail!("ACP adapters do not support pooled execution") })
    }

    fn serve_pooled(
        &self,
        _rpc: Native,
        _commands: mpsc::Receiver<crate::runtime::Command>,
        _retired: watch::Sender<bool>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>> {
        Box::pin(async { bail!("ACP adapters do not support pooled execution") })
    }
}

#[cfg(feature = "acp-v2")]
impl RuntimeAdapter for AcpV2Adapter {
    fn backend(&self) -> &'static str {
        "acp-v2"
    }

    fn descriptor(&self) -> &'static AdapterDescriptor {
        &ACP_V2_DESCRIPTOR
    }

    fn session_strategy(&self) -> &'static str {
        "ephemeral"
    }

    fn publishes_capabilities(&self) -> bool {
        false
    }

    fn configure_process(&self, _launch: &Launch, _command: &mut Command, _pooled: bool) {}

    fn run_direct<'a>(&'a self, session: &'a Session, pipes: Pipes) -> AdapterFuture<'a> {
        Box::pin(async move { crate::harness::acp::v2::run(session, pipes).await })
    }

    fn run_pooled<'a>(&'a self, _session: &'a Session, _rpc: Native) -> AdapterFuture<'a> {
        Box::pin(async { bail!("ACP adapters do not support pooled execution") })
    }

    fn serve_pooled(
        &self,
        _rpc: Native,
        _commands: mpsc::Receiver<crate::runtime::Command>,
        _retired: watch::Sender<bool>,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send>> {
        Box::pin(async { bail!("ACP adapters do not support pooled execution") })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::harness::{
        AdapterOutcome, CleanupReceipt, InjectionRequest, InputEnvelope, LifecycleGuard,
        LifecycleIdentity, LifecyclePhase, ResumeBinding,
    };

    #[test]
    fn registry_has_one_factory_per_compatibility_backend() {
        let names: Vec<_> = registry().backends().collect();
        assert!(names.contains(&"codex"));
        assert!(names.contains(&"claude"));
        assert!(names.contains(&"dsh"));
        assert!(names.contains(&"bridge-v1"));
        assert!(names.contains(&"acp-v1"));
        assert_eq!(
            names.len(),
            names
                .iter()
                .collect::<std::collections::BTreeSet<_>>()
                .len()
        );
        for name in names {
            assert_eq!(resolve(name).unwrap().backend(), name);
        }
        for descriptor in registry().descriptors() {
            let adapter = resolve(descriptor.harness_id()).unwrap();
            assert_eq!(
                adapter.descriptor().transport_id(),
                descriptor.transport_id()
            );
        }
    }

    #[test]
    fn executable_registry_is_the_canonical_driver_inventory() {
        let registered: Vec<_> = registry().descriptors().collect();
        let public: Vec<_> = crate::decisions::assembly::DRIVERS
            .iter()
            .filter(|descriptor| descriptor.backend != "acp-v2" || cfg!(feature = "acp-v2"))
            .collect();
        assert_eq!(registered.len(), public.len());
        for (runtime, public) in registered.iter().zip(public) {
            assert_eq!(runtime.backend(), public.backend);
            assert_eq!(runtime.harness_id(), public.backend);
            assert_eq!(runtime.transport_id(), public.transport());
            assert_eq!(runtime.session_strategy(), public.session_strategy);
            assert_eq!(runtime.resume_mode(), public.resume);
            assert_eq!(runtime.driver.native, public.native);
            assert_eq!(runtime.driver.adapters, public.adapters);
            let expected_gateway = match public.backend {
                "codex" => (Some("OPENAI_BASE_URL"), Some("OPENAI_API_KEY")),
                "claude" => (Some("ANTHROPIC_BASE_URL"), Some("ANTHROPIC_API_KEY")),
                "dsh" => (Some("DSH_OPENAI_BASE_URL"), Some("DSH_OPENAI_API_KEY")),
                _ => (None, None),
            };
            assert_eq!(
                (runtime.gateway_base_url_env, runtime.gateway_api_key_env),
                expected_gateway
            );
        }
    }

    #[test]
    fn model_gateway_identity_is_adapter_owned() {
        assert!(model_gateway_compatible("codex", "openai-responses"));
        assert!(model_gateway_compatible("claude", "anthropic-messages"));
        assert!(!model_gateway_compatible("claude", "openai-responses"));
        assert_eq!(
            model_api_key_env("dsh").unwrap(),
            Some("DSH_OPENAI_API_KEY")
        );
        assert_eq!(
            resolve("codex").unwrap().descriptor().transport_id(),
            "codex-native"
        );
        assert_eq!(
            program_source("bridge-v1").unwrap(),
            ProgramSource::BridgeAgent
        );
        assert_eq!(program_source("acp-v1").unwrap(), ProgramSource::AcpAgent);
        assert_eq!(program_source("codex").unwrap(), ProgramSource::Backend);
        assert_eq!(probe_kind("codex").unwrap(), ProbeKind::Codex);
        assert_eq!(probe_kind("claude").unwrap(), ProbeKind::Sdk);
        #[cfg(feature = "acp-v2")]
        assert_eq!(probe_kind("acp-v2").unwrap(), ProbeKind::AcpV2);
        #[cfg(not(feature = "acp-v2"))]
        assert!(probe_kind("acp-v2").is_err());
        assert!(supports_mode("acp-v1", "session-options").unwrap());
        assert!(supports_model_selection("codex").unwrap());
        assert!(supports_structured_attachments("codex").unwrap());
        #[cfg(feature = "acp-v2")]
        {
            assert!(!supports_mode("acp-v2", "session-options").unwrap());
            assert!(!supports_model_selection("acp-v2").unwrap());
            assert!(!supports_structured_attachments("acp-v2").unwrap());
        }
        #[cfg(not(feature = "acp-v2"))]
        {
            assert!(supports_mode("acp-v2", "session-options").is_err());
            assert!(supports_model_selection("acp-v2").is_err());
            assert!(supports_structured_attachments("acp-v2").is_err());
        }
    }

    #[test]
    fn unknown_backend_is_rejected_before_process_start() {
        let error = resolve("missing-harness")
            .err()
            .expect("unknown backend must be rejected")
            .to_string();
        assert!(error.contains("unsupported harness adapter"));
    }

    #[test]
    fn kernel_core_resolves_protocols_only_through_the_adapter_boundary() {
        // Keep this architectural rule close to the registry so a future
        // protocol addition cannot silently reintroduce vendor dispatch in
        // lifecycle code. Adapter implementations and fixtures are exempt.
        for source in [
            include_str!("../process.rs"),
            include_str!("../session.rs"),
            include_str!("../runtime/mod.rs"),
            include_str!("../bridge.rs"),
            include_str!("../driver/registry.rs"),
        ] {
            for forbidden in [
                "run_codex",
                "crate::bridge::run",
                "crate::harness::acp::run",
                "crate::harness::acp::v2::run",
                "backend == \"codex\"",
                "backend == \"claude\"",
                "backend == \"dsh\"",
                "spec.backend ==",
                "matches!(spec.backend",
            ] {
                assert!(
                    !source.contains(forbidden),
                    "kernel core contains direct Harness dispatch: {forbidden}"
                );
            }
        }
        let config = include_str!("../config.rs");
        for forbidden in [
            "DSH_OPENAI_BASE_URL",
            "ANTHROPIC_BASE_URL",
            "OPENAI_BASE_URL",
            "match spec.backend.as_str()",
        ] {
            assert!(
                !config.contains(forbidden),
                "model gateway dispatch leaked into config.rs: {forbidden}"
            );
        }
        for source in [
            include_str!("../config.rs"),
            include_str!("../driver/probe.rs"),
            include_str!("../driver/registry.rs"),
        ] {
            for forbidden in [
                "\"bridge-v1\"",
                "\"acp-v1\"",
                "\"acp-v2\"",
                "\"codex\"",
                "\"claude\"",
                "\"dsh\"",
            ] {
                assert!(
                    !source.contains(forbidden),
                    "configuration/probe dispatch leaked a backend literal: {forbidden}"
                );
            }
        }
    }

    #[test]
    fn core_support_modules_do_not_call_concrete_harness_runners() {
        // These modules may own policy, catalog, MCP, extension and host
        // decisions, but concrete protocol execution belongs to this registry
        // and the adapter-owned directories. Keep the dependency direction
        // explicit so a convenience call cannot bypass the SPI later.
        for source in [
            include_str!("../catalog.rs"),
            include_str!("../mcp.rs"),
            include_str!("../decisions/settlement.rs"),
            include_str!("../decisions/routing.rs"),
            include_str!("../decisions/node/pool.rs"),
            include_str!("../extensions.rs"),
            include_str!("../extensions/relay.rs"),
            include_str!("../extension_catalog.rs"),
            include_str!("../server/limits.rs"),
            include_str!("../host.rs"),
        ] {
            for forbidden in [
                "crate::harness::codex::",
                "crate::harness::acp::",
                "crate::harness_sdk::",
                "crate::bridge::run",
                "crate::driver::run_codex",
            ] {
                assert!(
                    !source.contains(forbidden),
                    "core support module bypasses the Harness Adapter SPI: {forbidden}"
                );
            }
        }
    }

    fn assert_lifecycle_conformance(descriptor: &'static AdapterDescriptor) {
        let identity = LifecycleIdentity::new(
            "tenant-conformance",
            format!("run:{}", descriptor.harness_id()),
            format!("session:{}", descriptor.harness_id()),
            "runtime-revision-conformance",
            descriptor.harness_id(),
        );
        let capabilities = descriptor
            .capabilities()
            .into_iter()
            .map(str::to_owned)
            .collect::<Vec<_>>();
        let required = capabilities
            .first()
            .cloned()
            .into_iter()
            .collect::<Vec<_>>();
        let mut guard = LifecycleGuard::new(identity.clone(), capabilities).unwrap();

        // Capability negotiation is explicit, including unsupported features.
        assert!(matches!(
            guard.prepare(&["__conformance_missing_capability__".into()]),
            Err(crate::harness::HarnessError::MissingCapability(capability))
                if capability == "__conformance_missing_capability__"
        ));
        guard.prepare(&required).unwrap();
        guard.start().unwrap();
        assert_eq!(guard.phase(), LifecyclePhase::Running);
        guard.send_input(&InputEnvelope::default()).unwrap();
        guard.inject(&InjectionRequest::default()).unwrap();
        guard.deliver_body().unwrap();

        // Interrupt fences output and is safe to repeat. A matching resume
        // restores delivery while preserving all execution identity fields.
        guard.interrupt().unwrap();
        guard.interrupt().unwrap();
        assert!(guard.deliver_body().is_err());
        let mismatched = ResumeBinding {
            owner_id: "wrong-owner".into(),
            run_id: identity.run_id.clone(),
            session_id: identity.session_id.clone(),
            runtime_revision: identity.runtime_revision.clone(),
            checkpoint: None,
        };
        assert!(guard.resume(&mismatched).is_err());
        let matching = ResumeBinding {
            owner_id: identity.owner_id.clone(),
            run_id: identity.run_id.clone(),
            session_id: identity.session_id.clone(),
            runtime_revision: identity.runtime_revision.clone(),
            checkpoint: None,
        };
        guard.resume(&matching).unwrap();
        guard.send_input(&InputEnvelope::default()).unwrap();

        let terminal = AdapterOutcome {
            cleanup: CleanupReceipt {
                process_reaped: true,
                channels_closed: true,
                leases_released: true,
                ..CleanupReceipt::default()
            },
            status: Some("succeeded".into()),
        };
        let first = guard.finish(terminal.clone()).unwrap();
        assert_eq!(first, terminal);
        assert_eq!(guard.phase(), LifecyclePhase::Finished);
        // A second finish cannot replace the first terminal outcome.
        let second = guard
            .finish(AdapterOutcome {
                cleanup: CleanupReceipt::default(),
                status: Some("failed".into()),
            })
            .unwrap();
        assert_eq!(second, terminal);
        assert!(guard.send_input(&InputEnvelope::default()).is_err());
        assert!(guard.inject(&InjectionRequest::default()).is_err());
        assert!(guard.deliver_body().is_err());
    }

    #[test]
    fn every_builtin_harness_passes_lifecycle_conformance() {
        for descriptor in registry().descriptors() {
            assert_lifecycle_conformance(descriptor);
        }
    }

    #[test]
    fn lifecycle_conformance_names_all_builtin_adapters() {
        let mut names = registry()
            .descriptors()
            .map(|item| item.harness_id())
            .collect::<Vec<_>>();
        names.sort_unstable();
        assert!(names.contains(&"codex"));
        assert!(names.contains(&"claude"));
        assert!(names.contains(&"dsh"));
        assert!(names.contains(&"bridge-v1"));
        assert!(names.contains(&"acp-v1"));
        #[cfg(feature = "acp-v2")]
        assert!(names.contains(&"acp-v2"));
    }
}

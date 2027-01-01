//! Harness SPI shared by Rust drivers and controlled Node bridges.
//!
//! The kernel owns admission and lifecycle semantics. A harness adapter only
//! translates the vendor protocol and reports the capabilities it really
//! supports. Adapters must not manufacture completion or side-effect receipts.

mod acp;
mod codex;
mod lifecycle;
mod registry;

pub(crate) use registry::{ProbeKind, ProgramSource};

// The executable registry consumes the shared decision-layer inventory. This
// keeps the WASM decision crate and the native worker on one descriptor list.
pub use crate::decisions::assembly::{DRIVERS, DriverDescriptor};
pub use lifecycle::{LifecycleGuard, LifecycleIdentity, LifecyclePhase};

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::Value;

/// A capability advertised by an adapter. Strings keep the registry forward
/// compatible with new protocol features without changing the kernel enum.
pub type Capability = String;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessDescriptor {
    pub harness_id: String,
    pub backend: String,
    pub transport: String,
    pub session_strategy: String,
    pub resume_mode: String,
    #[serde(default)]
    pub capabilities: Vec<Capability>,
    pub health_probe: String,
    #[serde(default)]
    pub sandbox_requirements: Vec<String>,
    #[serde(default)]
    pub model_protocols: Vec<String>,
    pub version: String,
}

impl HarnessDescriptor {
    /// Validate the required identity and transport fields before registration.
    pub fn validate(&self) -> Result<(), HarnessError> {
        for (name, value) in [
            ("harnessId", &self.harness_id),
            ("backend", &self.backend),
            ("transport", &self.transport),
            ("sessionStrategy", &self.session_strategy),
            ("resumeMode", &self.resume_mode),
            ("healthProbe", &self.health_probe),
            ("version", &self.version),
        ] {
            if value.trim().is_empty() {
                return Err(HarnessError::InvalidDescriptor(name));
            }
        }
        if self.harness_id.len() > 128 || self.version.len() > 128 {
            return Err(HarnessError::InvalidDescriptor("identityLength"));
        }
        Ok(())
    }

    pub fn supports(&self, capability: &str) -> bool {
        self.capabilities.iter().any(|item| item == capability)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRequest {
    pub harness_id: String,
    pub model_ref: String,
    #[serde(default)]
    pub required_capabilities: Vec<Capability>,
    #[serde(default)]
    pub model_protocol: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ValidatedRun {
    pub harness_id: String,
    pub model_ref: String,
    pub capabilities: Vec<Capability>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessBinding {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub model_ref: String,
    #[serde(default)]
    pub config: Value,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeBinding {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_id: String,
    pub run_id: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub session_id: String,
    pub runtime_revision: String,
    #[serde(default)]
    pub checkpoint: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInput {
    pub text: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HarnessSession {
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub owner_id: String,
    pub session_id: String,
    pub run_id: String,
    pub runtime_revision: String,
}

/// Immutable preparation context passed through the adapter lifecycle. The
/// Kernel owns the binding and revision checks. Adapters may add protocol
/// state to `config`, but must not replace the execution identity.
#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterContext {
    pub binding: HarnessBinding,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PreparedAdapter {
    pub binding: HarnessBinding,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoundAdapter {
    pub session: HarnessSession,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputEnvelope {
    pub text: String,
    #[serde(default)]
    pub metadata: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InjectionRequest {
    pub text: String,
    #[serde(default)]
    pub client_request_id: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterOutcome {
    pub cleanup: CleanupReceipt,
    #[serde(default)]
    pub status: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupReceipt {
    pub session_id: String,
    pub process_reaped: bool,
    pub channels_closed: bool,
    pub leases_released: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum HarnessError {
    InvalidDescriptor(&'static str),
    DescriptorConflict,
    UnknownHarness(String),
    HarnessMismatch,
    MissingCapability(String),
    MissingModelProtocol(String),
    InvalidRequest(&'static str),
    SessionNotFound,
    Lifecycle(String),
}

impl std::fmt::Display for HarnessError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidDescriptor(field) => write!(f, "HARNESS_INVALID_DESCRIPTOR:{field}"),
            Self::DescriptorConflict => f.write_str("HARNESS_DESCRIPTOR_CONFLICT"),
            Self::UnknownHarness(id) => write!(f, "HARNESS_UNKNOWN:{id}"),
            Self::HarnessMismatch => f.write_str("HARNESS_ID_MISMATCH"),
            Self::MissingCapability(capability) => {
                write!(f, "HARNESS_CAPABILITY_UNAVAILABLE:{capability}")
            }
            Self::MissingModelProtocol(protocol) => {
                write!(f, "HARNESS_MODEL_PROTOCOL_UNAVAILABLE:{protocol}")
            }
            Self::InvalidRequest(field) => write!(f, "HARNESS_INVALID_REQUEST:{field}"),
            Self::SessionNotFound => f.write_str("HARNESS_SESSION_NOT_FOUND"),
            Self::Lifecycle(message) => write!(f, "HARNESS_LIFECYCLE:{message}"),
        }
    }
}

impl std::error::Error for HarnessError {}

impl HarnessDescriptor {
    pub fn validate_request(&self, request: &RunRequest) -> Result<ValidatedRun, HarnessError> {
        self.validate()?;
        if request.harness_id != self.harness_id {
            return Err(HarnessError::HarnessMismatch);
        }
        if request.model_ref.trim().is_empty() {
            return Err(HarnessError::InvalidRequest("modelRef"));
        }
        for required in &request.required_capabilities {
            if !self.supports(required) {
                return Err(HarnessError::MissingCapability(required.clone()));
            }
        }
        if let Some(protocol) = &request.model_protocol
            && !self.model_protocols.iter().any(|item| item == protocol)
        {
            return Err(HarnessError::MissingModelProtocol(protocol.clone()));
        }
        Ok(ValidatedRun {
            harness_id: self.harness_id.clone(),
            model_ref: request.model_ref.clone(),
            capabilities: request.required_capabilities.clone(),
        })
    }
}

pub type HarnessFuture<'a, T> = Pin<Box<dyn Future<Output = Result<T, HarnessError>> + Send + 'a>>;

/// Compatibility control-plane contract for external hosts and SDKs.
///
/// The process-owning execution path uses the executable registry in
/// `registry.rs` and its `RuntimeAdapter` boundary. This trait remains the
/// stable declarative open/resume/close contract used by existing integrations
/// while those callers migrate to the executable registry. Keeping that
/// distinction explicit prevents a new adapter from being registered here and
/// then accidentally bypassing the process lifecycle owner.
pub trait HarnessAdapter: Send + Sync {
    fn descriptor(&self) -> &HarnessDescriptor;
    fn validate(&self, request: &RunRequest) -> Result<ValidatedRun, HarnessError> {
        self.descriptor().validate_request(request)
    }
    fn open<'a>(&'a self, binding: HarnessBinding) -> HarnessFuture<'a, HarnessSession>;
    fn start<'a>(&'a self, session: &'a HarnessSession, input: RunInput) -> HarnessFuture<'a, ()>;
    fn cancel<'a>(&'a self, session: &'a HarnessSession) -> HarnessFuture<'a, ()>;
    fn resume<'a>(&'a self, binding: ResumeBinding) -> HarnessFuture<'a, HarnessSession>;
    fn close<'a>(&'a self, session: HarnessSession) -> HarnessFuture<'a, CleanupReceipt>;

    /// Full lifecycle SPI. These methods intentionally have safe defaults so
    /// an older integration can implement the compatibility methods above and
    /// migrate one operation at a time. New adapters should override the
    /// methods that own real protocol I/O.
    fn prepare<'a>(&'a self, context: &'a AdapterContext) -> HarnessFuture<'a, PreparedAdapter> {
        let binding = context.binding.clone();
        Box::pin(async move {
            self.descriptor().validate_request(&RunRequest {
                harness_id: self.descriptor().harness_id.clone(),
                model_ref: binding.model_ref.clone(),
                ..RunRequest::default()
            })?;
            Ok(PreparedAdapter { binding })
        })
    }

    fn start_prepared<'a>(&'a self, prepared: PreparedAdapter) -> HarnessFuture<'a, BoundAdapter> {
        Box::pin(async move {
            let session = self.open(prepared.binding).await?;
            Ok(BoundAdapter { session })
        })
    }

    fn send_input<'a>(
        &'a self,
        bound: &'a BoundAdapter,
        input: InputEnvelope,
    ) -> HarnessFuture<'a, ()> {
        Box::pin(async move {
            self.start(
                &bound.session,
                RunInput {
                    text: input.text,
                    metadata: input.metadata,
                },
            )
            .await
        })
    }

    fn inject<'a>(
        &'a self,
        bound: &'a BoundAdapter,
        request: InjectionRequest,
    ) -> HarnessFuture<'a, ()> {
        Box::pin(async move {
            let mut metadata = BTreeMap::new();
            if let Some(id) = request.client_request_id {
                metadata.insert("clientRequestId".into(), Value::String(id));
            }
            self.start(
                &bound.session,
                RunInput {
                    text: request.text,
                    metadata,
                },
            )
            .await
        })
    }

    fn interrupt<'a>(&'a self, bound: &'a BoundAdapter) -> HarnessFuture<'a, ()> {
        Box::pin(async move { self.cancel(&bound.session).await })
    }

    fn resume_prepared<'a>(&'a self, binding: ResumeBinding) -> HarnessFuture<'a, BoundAdapter> {
        Box::pin(async move {
            Ok(BoundAdapter {
                session: self.resume(binding).await?,
            })
        })
    }

    fn finish<'a>(&'a self, bound: BoundAdapter) -> HarnessFuture<'a, AdapterOutcome> {
        Box::pin(async move {
            let cleanup = self.close(bound.session).await?;
            Ok(AdapterOutcome {
                cleanup,
                status: Some("closed".into()),
            })
        })
    }
}

/// Registration boundary used by Host and bridges. It rejects malformed or
/// conflicting descriptors before a process can be admitted.
#[derive(Default)]
pub struct HarnessCatalog {
    adapters: BTreeMap<String, Arc<dyn HarnessAdapter>>,
}

impl HarnessCatalog {
    pub fn register(&mut self, adapter: Arc<dyn HarnessAdapter>) -> Result<(), HarnessError> {
        let descriptor = adapter.descriptor();
        descriptor.validate()?;
        if self.adapters.contains_key(&descriptor.harness_id) {
            return Err(HarnessError::DescriptorConflict);
        }
        self.adapters.insert(descriptor.harness_id.clone(), adapter);
        Ok(())
    }

    pub fn get(&self, harness_id: &str) -> Result<Arc<dyn HarnessAdapter>, HarnessError> {
        self.adapters
            .get(harness_id)
            .cloned()
            .ok_or_else(|| HarnessError::UnknownHarness(harness_id.to_owned()))
    }

    pub fn descriptors(&self) -> Vec<HarnessDescriptor> {
        self.adapters
            .values()
            .map(|item| item.descriptor().clone())
            .collect()
    }
}

/// Product-facing descriptors from the executable adapter registry. Keeping
/// this projection here makes the advertised inventory and the actual factory
/// registrations come from one source of truth.
pub fn executable_descriptors() -> Vec<Value> {
    registry::descriptor_values()
}

#[cfg(test)]
#[allow(clippy::items_after_test_module)]
mod tests {
    use super::*;
    use std::future::ready;

    struct Fixture {
        descriptor: HarnessDescriptor,
    }

    impl Fixture {
        fn new() -> Self {
            Self {
                descriptor: HarnessDescriptor {
                    harness_id: "fixture".into(),
                    backend: "fixture-v1".into(),
                    transport: "stdio".into(),
                    session_strategy: "session".into(),
                    resume_mode: "replay".into(),
                    capabilities: vec!["stream".into(), "tool".into()],
                    health_probe: "ping".into(),
                    sandbox_requirements: vec!["process-group".into()],
                    model_protocols: vec!["responses".into()],
                    version: "1.0.0".into(),
                },
            }
        }
    }

    impl HarnessAdapter for Fixture {
        fn descriptor(&self) -> &HarnessDescriptor {
            &self.descriptor
        }
        fn open<'a>(&'a self, binding: HarnessBinding) -> HarnessFuture<'a, HarnessSession> {
            Box::pin(ready(Ok(HarnessSession {
                owner_id: binding.owner_id,
                session_id: format!("session:{}", binding.run_id),
                run_id: binding.run_id,
                runtime_revision: binding.runtime_revision,
            })))
        }
        fn start<'a>(
            &'a self,
            _session: &'a HarnessSession,
            _input: RunInput,
        ) -> HarnessFuture<'a, ()> {
            Box::pin(ready(Ok(())))
        }
        fn cancel<'a>(&'a self, _session: &'a HarnessSession) -> HarnessFuture<'a, ()> {
            Box::pin(ready(Ok(())))
        }
        fn resume<'a>(&'a self, binding: ResumeBinding) -> HarnessFuture<'a, HarnessSession> {
            Box::pin(ready(Ok(HarnessSession {
                owner_id: binding.owner_id,
                session_id: format!("resume:{}", binding.run_id),
                run_id: binding.run_id,
                runtime_revision: binding.runtime_revision,
            })))
        }
        fn close<'a>(&'a self, session: HarnessSession) -> HarnessFuture<'a, CleanupReceipt> {
            Box::pin(ready(Ok(CleanupReceipt {
                session_id: session.session_id,
                process_reaped: true,
                channels_closed: true,
                leases_released: true,
            })))
        }
    }

    #[test]
    fn descriptor_negotiates_capabilities_and_protocol() {
        let fixture = Fixture::new();
        let request = RunRequest {
            harness_id: "fixture".into(),
            model_ref: "model".into(),
            required_capabilities: vec!["stream".into()],
            model_protocol: Some("responses".into()),
        };
        assert_eq!(fixture.validate(&request).unwrap().harness_id, "fixture");
        let missing = RunRequest {
            required_capabilities: vec!["approval".into()],
            ..request
        };
        assert!(matches!(
            fixture.validate(&missing),
            Err(HarnessError::MissingCapability(_))
        ));
    }

    #[test]
    fn catalog_rejects_duplicate_and_unknown() {
        let fixture: Arc<dyn HarnessAdapter> = Arc::new(Fixture::new());
        let mut catalog = HarnessCatalog::default();
        catalog.register(fixture.clone()).unwrap();
        assert!(matches!(
            catalog.register(fixture),
            Err(HarnessError::DescriptorConflict)
        ));
        assert!(matches!(
            catalog.get("missing"),
            Err(HarnessError::UnknownHarness(_))
        ));
        assert_eq!(catalog.descriptors().len(), 1);
    }

    #[test]
    fn malformed_descriptor_is_rejected() {
        let mut descriptor = Fixture::new().descriptor;
        descriptor.transport.clear();
        assert!(matches!(
            descriptor.validate(),
            Err(HarnessError::InvalidDescriptor("transport"))
        ));
    }

    #[test]
    fn fake_adapter_can_run_the_complete_lifecycle_spi() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let fixture: Arc<dyn HarnessAdapter> = Arc::new(Fixture::new());
            let mut catalog = HarnessCatalog::default();
            catalog.register(fixture).unwrap();
            let adapter = catalog.get("fixture").unwrap();
            let context = AdapterContext {
                binding: HarnessBinding {
                    owner_id: "owner-1".into(),
                    run_id: "run-1".into(),
                    runtime_revision: "rev-1".into(),
                    model_ref: "fixture-model".into(),
                    config: Value::Null,
                },
            };
            let prepared = adapter.prepare(&context).await.unwrap();
            let bound = adapter.start_prepared(prepared).await.unwrap();
            adapter
                .send_input(
                    &bound,
                    InputEnvelope {
                        text: "hello".into(),
                        metadata: BTreeMap::new(),
                    },
                )
                .await
                .unwrap();
            adapter
                .inject(
                    &bound,
                    InjectionRequest {
                        text: "continue".into(),
                        client_request_id: Some("client-1".into()),
                    },
                )
                .await
                .unwrap();
            adapter.interrupt(&bound).await.unwrap();
            let outcome = adapter.finish(bound).await.unwrap();
            assert_eq!(outcome.status.as_deref(), Some("closed"));
            assert!(outcome.cleanup.process_reaped);
            assert!(outcome.cleanup.channels_closed);
            assert!(outcome.cleanup.leases_released);
        });
    }
}

/// Configure the child process through the resolved Harness adapter.
pub(crate) fn configure_process(
    launch: &crate::config::Launch,
    command: &mut tokio::process::Command,
    pooled: bool,
) -> anyhow::Result<()> {
    let adapter = registry::resolve(&launch.spec.backend)?;
    adapter.configure_process(launch, command, pooled);
    Ok(())
}

pub(crate) fn model_gateway_compatible(backend: &str, protocol: &str) -> bool {
    registry::model_gateway_compatible(backend, protocol)
}

pub(crate) fn configure_model_gateway(
    backend: &str,
    gateway: &crate::model::ModelGateway,
    program: &mut crate::config::Program,
) -> anyhow::Result<()> {
    registry::configure_model_gateway(backend, gateway, program)
}

pub(crate) fn model_api_key_env(backend: &str) -> anyhow::Result<Option<&'static str>> {
    registry::model_api_key_env(backend)
}

pub(crate) fn program_source(backend: &str) -> anyhow::Result<registry::ProgramSource> {
    registry::program_source(backend)
}

pub(crate) fn probe_kind(backend: &str) -> anyhow::Result<registry::ProbeKind> {
    registry::probe_kind(backend)
}

pub(crate) fn supports_mode(backend: &str, mode: &str) -> anyhow::Result<bool> {
    registry::supports_mode(backend, mode)
}

pub(crate) fn supports_model_selection(backend: &str) -> anyhow::Result<bool> {
    registry::supports_model_selection(backend)
}

pub(crate) fn supports_structured_attachments(backend: &str) -> anyhow::Result<bool> {
    registry::supports_structured_attachments(backend)
}

pub(crate) fn requires_bridge_version(backend: &str) -> anyhow::Result<bool> {
    registry::requires_bridge_version(backend)
}

pub(crate) fn mcp_behavior(backend: &str) -> anyhow::Result<registry::McpBehavior> {
    registry::mcp_behavior(backend)
}

pub(crate) fn mcp_requires_approval(backend: &str) -> bool {
    mcp_behavior(backend)
        .map(|value| value.requires_approval)
        .unwrap_or(true)
}

pub(crate) fn supports_host_mcp(backend: &str) -> bool {
    mcp_behavior(backend)
        .map(|value| value.supports_host_mcp)
        .unwrap_or(false)
}

pub(crate) fn transport_id(backend: &str) -> anyhow::Result<&'static str> {
    Ok(registry::resolve(backend)?.descriptor().transport_id())
}

pub(crate) fn publishes_capabilities(backend: &str) -> bool {
    registry::resolve(backend)
        .map(|adapter| adapter.publishes_capabilities())
        .unwrap_or(false)
}

pub(crate) fn session_strategy(backend: &str) -> anyhow::Result<&'static str> {
    registry::session_strategy(backend)
}

pub(crate) fn steering_requires_ephemeral(backend: &str) -> anyhow::Result<bool> {
    registry::steering_requires_ephemeral(backend)
}

pub(crate) fn has_steering_grant(launch: &crate::config::Launch) -> bool {
    registry::has_steering_grant(launch).unwrap_or(false)
}

/// Execute an isolated process through the registered Harness adapter.
pub(crate) async fn run_direct(
    session: &crate::session::Session,
    pipes: crate::process::Pipes,
) -> anyhow::Result<&'static str> {
    let adapter = registry::resolve(&session.launch().spec.backend)?;
    adapter.run_direct(session, pipes).await
}

/// Execute a pooled channel through the registered Harness adapter.
pub(crate) async fn run_pooled(
    session: &crate::session::Session,
    rpc: crate::native::Native,
) -> anyhow::Result<&'static str> {
    let adapter = registry::resolve(&session.launch().spec.backend)?;
    adapter.run_pooled(session, rpc).await
}

/// Start a pooled protocol server through the same adapter registry.
pub(crate) async fn serve_pooled(
    backend: &str,
    rpc: crate::native::Native,
    commands: tokio::sync::mpsc::Receiver<crate::runtime::Command>,
    retired: tokio::sync::watch::Sender<bool>,
) -> anyhow::Result<()> {
    let adapter = registry::resolve(backend)?;
    adapter.serve_pooled(rpc, commands, retired).await
}

//! Harness SPI shared by Rust drivers and controlled Node bridges.
//!
//! The kernel owns admission and lifecycle semantics. A harness adapter only
//! translates the vendor protocol and reports the capabilities it really
//! supports. Adapters must not manufacture completion or side-effect receipts.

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
    pub run_id: String,
    pub runtime_revision: String,
    pub model_ref: String,
    #[serde(default)]
    pub config: Value,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeBinding {
    pub run_id: String,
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
    pub session_id: String,
    pub run_id: String,
    pub runtime_revision: String,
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

/// Vendor-specific protocol implementation. Admission and resource limits are
/// intentionally outside this trait and remain owned by the Rust Host.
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

#[cfg(test)]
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
}

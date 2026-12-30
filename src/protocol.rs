//! Adapter inventory and canonical run transitions shared by the Rust worker
//! and generated SDKs. Inventory is an upper bound. Always preflight the run.
pub use crate::policy::contracts::Phase;
use crate::policy::contracts::{EARLY, PHASE_ERRORS, PHASES, QUESTION_KINDS, TRANSITIONS};
use anyhow::Result;
use serde_json::{Value, json};

pub use crate::decisions::assembly::{DRIVERS, DriverDescriptor};

/// Only drivers compiled into this worker may be selected.
pub fn driver(backend: &str) -> Option<&'static DriverDescriptor> {
    DRIVERS
        .iter()
        .find(|d| d.backend == backend && (backend != "acp-v2" || cfg!(feature = "acp-v2")))
}

/// Product-facing Harness descriptors. Backend names remain accepted by the
/// worker for compatibility, while new consumers can key on transport and
/// harnessId without maintaining a second inventory.
pub fn harnesses() -> Vec<Value> {
    crate::decisions::assembly::harness_descriptors()
}

impl Phase {
    /// Replay and payload validation happen before advancing the phase.
    pub fn advance(self, kind: &str, data: &Value) -> Result<Self> {
        let early = data["outcome"].as_str().is_some_and(|v| EARLY.contains(&v));
        self.transition(kind, early).map_err(anyhow::Error::msg)
    }
}

/// Native failure cannot turn into success. Incomplete cleanup may only
/// downgrade the result to interrupted.
pub use crate::decisions::ledger::can_close;

/// Stable export independent of local feature flags. Deployed availability
/// comes from kernel.catalog and run.preview, never from the static manifest.
pub fn manifest() -> Value {
    let schema: Value =
        serde_json::from_str(include_str!("../docs/contracts/runtime-event.schema.json")).unwrap();
    let mut drivers = json!(DRIVERS);
    for (entry, driver) in drivers.as_array_mut().unwrap().iter_mut().zip(DRIVERS) {
        entry["capabilities"] = json!(driver.host_capabilities());
    }
    let outcomes = &schema["$defs"]["run.closed"]["properties"]["outcome"]["enum"];
    let mut closure = json!({});
    for value in outcomes.as_array().unwrap() {
        let native = value.as_str().unwrap();
        closure[native] = outcomes
            .as_array()
            .unwrap()
            .iter()
            .filter(|outcome| can_close(native, outcome))
            .cloned()
            .collect();
    }
    let bounds = crate::config::EXECUTION_SECONDS;
    json!({
        "version":schema["properties"]["eventVersion"]["const"], "drivers":drivers,
        "harnesses":harnesses(),
        "events":schema["properties"]["type"]["enum"], "closeOutcomes":closure,
        "toolStatuses":schema["$defs"]["tool.completed"]["properties"]["status"]["enum"],
        "transitions":TRANSITIONS, "earlyOutcomes":EARLY, "phases":PHASES, "phaseErrors":PHASE_ERRORS,
        "executionTimeoutSeconds":{"min":bounds.start(), "max":bounds.end(), "default":crate::config::default_timeout()},
        "historyLimits":{
            "maxBytes":crate::policy::context::HISTORY_BYTES,
            "maxMessages":crate::policy::context::HISTORY_MESSAGES,
            "contentChars":crate::policy::context::CONTENT_CHARS,
            "agentChars":crate::policy::context::ID_CHARS,
        },
        "serverLimits":crate::server::limit_manifest(),
        "serverChannelReserve":crate::server::CHANNEL_RESERVE,
        "evidence":crate::evidence::manifest(), "questionKinds":QUESTION_KINDS,
    })
}

/// Check v1 messages with the same schemas used by the Worker.
pub use crate::wire::{FRAME_LIMIT, params, read_frame, result, runtime};

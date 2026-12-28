//! Adapter inventory and canonical run transitions shared by the Rust worker
//! and generated SDKs. Inventory is an upper bound. Always preflight the run.
pub use crate::policy::contracts::Phase;
use crate::policy::contracts::{EARLY, PHASE_ERRORS, PHASES, QUESTION_KINDS, TRANSITIONS};
use anyhow::Result;
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DriverDescriptor {
    pub backend: &'static str,
    pub session_strategy: &'static str,
    pub resume: &'static str,
    /// Direct execution capabilities, before deployment policy or negotiation.
    pub native: &'static [&'static str],
    /// Optional routes via a host RPC, explicit instruction injection or MCP.
    pub adapters: &'static [&'static str],
}

pub const DRIVERS: &[DriverDescriptor] = &[
    DriverDescriptor {
        backend: "codex",
        session_strategy: "shared",
        resume: "native",
        native: &[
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
        adapters: &[],
    },
    DriverDescriptor {
        backend: "claude",
        session_strategy: "session",
        resume: "native",
        native: &[
            "image-input",
            "approval",
            "native-resume",
            "system-prompt",
            "prompt-injection",
            "mcp",
            "stream",
        ],
        adapters: &["host-mcp", "instructions"],
    },
    DriverDescriptor {
        backend: "dsh",
        session_strategy: "shared",
        resume: "native",
        native: &[
            "mcp",
            "image-input",
            "native-resume",
            "interaction",
            "system-prompt",
            "prompt-injection",
            "callback-tools",
            "stream",
        ],
        adapters: &["instructions"],
    },
    DriverDescriptor {
        backend: "acp-v1",
        session_strategy: "ephemeral",
        resume: "native",
        native: &[
            "session-options",
            "image-input",
            "file-diffs",
            "approval",
            "native-resume",
            "mcp",
            "stream",
        ],
        adapters: &["host-mcp", "instructions"],
    },
    DriverDescriptor {
        backend: "acp-v2",
        session_strategy: "ephemeral",
        resume: "none",
        native: &["stream"],
        adapters: &["instructions"],
    },
    DriverDescriptor {
        backend: "bridge-v1",
        session_strategy: "ephemeral",
        resume: "replay",
        native: &[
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
        adapters: &["instructions"],
    },
];

/// Only drivers compiled into this worker may be selected.
pub fn driver(backend: &str) -> Option<&'static DriverDescriptor> {
    DRIVERS
        .iter()
        .find(|d| d.backend == backend && (backend != "acp-v2" || cfg!(feature = "acp-v2")))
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
pub(crate) fn can_close(native: &str, outcome: &Value) -> bool {
    outcome == native || outcome == "interrupted"
}

impl DriverDescriptor {
    /// The public v1 host registry also includes capabilities made available
    /// via adapters. These are never added to the native policy allow-list.
    fn host_capabilities(&self) -> Vec<&'static str> {
        let mut result: Vec<_> = self
            .native
            .iter()
            .copied()
            .filter(|key| {
                matches!(
                    *key,
                    "stream" | "approval" | "mcp" | "callback-tools" | "skills" | "steer"
                )
            })
            .collect();
        result.push("cancel");
        if self.resume == "native" {
            result.push("resume");
        }
        if self.adapters.contains(&"host-mcp") {
            result.push("callback-tools");
        }
        if self.adapters.contains(&"instructions") {
            result.push("skills");
        }
        result
    }
}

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

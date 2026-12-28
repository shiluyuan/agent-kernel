//! Adapter inventory and canonical run transitions shared by the Rust worker
//! and generated SDKs. Inventory is an upper bound. Always preflight the run.
use anyhow::{Result, bail, ensure};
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

#[derive(Clone, Copy, Debug, Default, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    #[default]
    Idle,
    Running,
    Ended,
    Closed,
}

use Phase::*;
// A turn may be cancelled or denied admission before a harness reads its input.
// Only a successful outcome absolutely requires acceptance. Adapters may close
// on a transport error without reporting a native end.
const EARLY: &[&str] = &["failed", "cancelled", "interrupted"];
const TRANSITIONS: &[(Phase, &str, Phase)] = &[
    (Idle, "run.input_accepted", Running),
    (Running, "run.native_ended", Ended),
    (Idle, "run.closed", Closed),
    (Running, "run.closed", Closed),
    (Ended, "run.closed", Closed),
];
impl Phase {
    /// Move only on a new, validated event. A duplicate replay is a no-op
    /// handled by the host store, before invoking this method.
    pub fn advance(self, kind: &str, data: &Value) -> Result<Self> {
        ensure!(self != Closed, "runtime_event_after_close");
        if self == Idle && kind == "run.closed" {
            ensure!(
                data["outcome"].as_str().is_some_and(|v| EARLY.contains(&v)),
                "runtime_close_before_input"
            );
        }
        if kind == "run.native_ended" && self == Idle {
            bail!("runtime_native_end_before_input");
        }
        for &(from, event, to) in TRANSITIONS {
            if event == kind && from == self {
                return Ok(to);
            }
        }
        ensure!(
            !TRANSITIONS.iter().any(|t| t.1 == kind),
            "runtime_invalid_transition"
        );
        Ok(self)
    }
}

/// Stable export independent of local feature flags. Deployed availability
/// comes from kernel.catalog and run.preview, never from the static manifest.
pub fn manifest() -> Value {
    let schema: Value =
        serde_json::from_str(include_str!("../docs/contracts/runtime-event.schema.json")).unwrap();
    json!({
        "version":1, "drivers":DRIVERS, "events":schema["properties"]["type"]["enum"],
        "transitions":TRANSITIONS, "earlyOutcomes":EARLY,
    })
}

//! Static, feature-independent inventory shared by the protocol export,
//! native callers and JS projections. A descriptor never authorizes a run.
use super::{HashSet, Source, unique, valid_text};
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use serde_json::{Value, json};
use std::{collections::BTreeSet, sync::LazyLock};

#[derive(Debug, Serialize)]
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

impl DriverDescriptor {
    /// The public v1 host registry also includes capabilities made available
    /// via adapters. These are never added to the native policy allow-list.
    pub(crate) fn host_capabilities(&self) -> Vec<&'static str> {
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

    /// Stable transport metadata for products that need to distinguish a
    /// Harness from the legacy backend field. The backend remains in the
    /// descriptor as a compatibility alias and is still the worker's
    /// authorization key.
    pub fn transport(&self) -> &'static str {
        match self.backend {
            "codex" => "codex-native",
            "claude" | "dsh" => "sdk-node",
            "acp-v1" | "acp-v2" => "acp",
            "bridge-v1" => "bridge-v1",
            _ => "remote-http",
        }
    }

    pub fn model_protocols(&self) -> &'static [&'static str] {
        match self.backend {
            "codex" | "dsh" => &["responses"],
            "claude" => &["messages"],
            "acp-v1" | "acp-v2" => &["acp"],
            "bridge-v1" => &["bridge-v1"],
            _ => &[],
        }
    }

    pub fn health_probe(&self) -> &'static str {
        match self.backend {
            "codex" | "claude" | "dsh" => "executable",
            "acp-v1" | "acp-v2" => "acp",
            "bridge-v1" => "bridge",
            _ => "transport",
        }
    }

    pub fn sandbox_requirements(&self) -> &'static [&'static str] {
        match self.backend {
            "codex" | "claude" | "dsh" => &["process-group"],
            _ => &[],
        }
    }

    /// Full descriptor capabilities. This is deliberately broader than the
    /// host registry projection used by v1 policy checks.
    pub fn descriptor_capabilities(&self) -> Vec<&'static str> {
        let mut result = self.native.to_vec();
        let add = |items: &mut Vec<&'static str>, value| {
            if !items.contains(&value) {
                items.push(value);
            }
        };
        if self.adapters.contains(&"host-mcp") {
            add(&mut result, "callback-tools");
        }
        if self.adapters.contains(&"instructions") {
            add(&mut result, "skills");
        }
        if self.resume == "replay" {
            add(&mut result, "replay-resume");
        }
        add(&mut result, "cancel");
        result
    }

    /// Return the product-facing descriptor while retaining legacy backend
    /// fields. `harness_id` is an agentRef for ACP/bridge entries and the
    /// backend name for built-in entries.
    pub fn harness_descriptor(&self, harness_id: &str) -> Value {
        json!({
            "harnessId": harness_id,
            "transportId": self.transport(),
            "transport": self.transport(),
            "version": 1,
            "sessionStrategy": self.session_strategy,
            "resumeMode": self.resume,
            "capabilities": self.descriptor_capabilities(),
            "modelProtocols": self.model_protocols(),
            "healthProbe": self.health_probe(),
            "testedVersions": Vec::<String>::new(),
            "sandboxRequirements": self.sandbox_requirements(),
            // Compatibility aliases for v1 callers.
            "backend": self.backend,
            "resume": self.resume,
        })
    }
}

pub fn harness_descriptors() -> Vec<Value> {
    DRIVERS
        .iter()
        .map(|driver| driver.harness_descriptor(driver.backend))
        .collect()
}

pub(super) static BACKENDS: LazyLock<Vec<String>> =
    LazyLock::new(|| DRIVERS.iter().map(|d| d.backend.to_owned()).collect());

const MAX_CAPS: usize = 32;

// The v1 host accepts any *known* declaration. Whether this backend can
// actually provide a capability in a deployment is decided by run.preview.
pub(super) static SHAPE: LazyLock<Value> = LazyLock::new(|| {
    let strategies: BTreeSet<_> = DRIVERS.iter().map(|d| d.session_strategy).collect();
    let resume: BTreeSet<_> = DRIVERS.iter().map(|d| d.resume).collect();
    let features: BTreeSet<_> = DRIVERS
        .iter()
        .flat_map(DriverDescriptor::host_capabilities)
        .collect();
    json!({"name":"driver","fields":{
        "backend":{"choices":*BACKENDS},
        "version":null,
        "sessionStrategy":{"choices":strategies},
        "resume":{"choices":resume},
        "capabilities":[MAX_CAPS,{"choices":features}]
    }})
});

pub(super) fn spec(input: &Value, source: Source<'_>) -> Result<Value> {
    let Some(data) = input.as_object() else {
        bail!("Invalid driver definition")
    };
    let fields = &SHAPE["fields"];
    for key in data.keys() {
        ensure!(fields.get(key).is_some(), "Unknown driver field {key}");
    }
    let choice = |key: &str, reason: &str| -> Result<&Value> {
        let v = &input[key];
        ensure!(valid_text(v, 64, source), "Invalid driver {key}");
        ensure!(
            fields[key]["choices"].as_array().unwrap().contains(v),
            "{reason}"
        );
        Ok(v)
    };
    let backend = choice("backend", "Unsupported driver backend")?;
    let version = match data.get("version") {
        None => 1,
        Some(v) => match v.as_u64() {
            Some(n @ 1..=9_007_199_254_740_991) => n,
            _ => bail!("Invalid driver version"),
        },
    };
    let strategy = choice("sessionStrategy", "Unsupported session strategy")?;
    let resume = choice("resume", "Unsupported driver resume mode")?;
    let Some(items) = input["capabilities"]
        .as_array()
        .filter(|a| a.len() <= MAX_CAPS)
    else {
        bail!("Invalid driver capabilities")
    };
    ensure!(
        items.iter().all(|v| valid_text(v, 64, source)),
        "Invalid driver capabilities"
    );
    ensure!(unique(items.iter()), "Duplicate driver capabilities");
    let features = fields["capabilities"][1]["choices"].as_array().unwrap();
    ensure!(
        items.iter().all(|v| features.contains(v)),
        "Unsupported driver capability"
    );
    Ok(
        json!({"backend":backend,"version":version,"sessionStrategy":strategy,
        "resume":resume,"capabilities":items}),
    )
}

pub(super) fn registry(input: &Value, source: Source<'_>) -> Result<Value> {
    let Some(items) = input.as_array().filter(|a| a.len() <= DRIVERS.len()) else {
        bail!("Invalid driver registry")
    };
    let mut seen = HashSet::new();
    let mut result = Vec::with_capacity(items.len());
    for raw in items {
        let item = spec(raw, source)?;
        ensure!(seen.insert(&raw["backend"]), "Duplicate driver backend");
        result.push(item);
    }
    Ok(Value::Array(result))
}

/// Normalize a v1 declaration without filtering by local deployment.
pub fn normalize_driver(input: &Value) -> Result<Value> {
    spec(
        input,
        Source {
            drivers: &BACKENDS,
            projected: false,
        },
    )
}

/// Preserve the public descriptor order and reject repeated backends.
pub fn normalize_registry(input: &Value) -> Result<Value> {
    registry(
        input,
        Source {
            drivers: &BACKENDS,
            projected: false,
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inventory_roundtrips_without_authorizing_a_local_driver() {
        let all: Vec<_> = DRIVERS.iter().map(|driver| json!({
            "backend":driver.backend, "version":1, "resume":driver.resume,
            "sessionStrategy":driver.session_strategy, "capabilities":driver.host_capabilities()
        })).collect();
        let all = Value::Array(all);
        assert_eq!(normalize_registry(&all).unwrap(), all);
        let custom = json!({"backend":"acp-v2","resume":"replay","sessionStrategy":"shared",
            "capabilities":["stream","resume","callback-tools"]});
        assert_eq!(normalize_driver(&custom).unwrap()["version"], 1);
        assert_eq!(
            normalize_registry(&json!([custom, custom]))
                .unwrap_err()
                .to_string(),
            "Duplicate driver backend"
        );
    }

    #[test]
    fn private_metadata_and_forged_slots_are_never_descriptors() {
        let mut spec = json!({"backend":"codex", "resume":"native", "sessionStrategy":"shared",
            "capabilities":["stream"]});
        for version in [
            json!(0),
            json!(9_007_199_254_740_992u64),
            Value::Null,
            json!("1"),
        ] {
            spec["version"] = version;
            assert!(normalize_driver(&spec).is_err());
        }
        spec["version"] = json!(9_007_199_254_740_991u64);
        assert!(normalize_driver(&spec).is_ok());
        spec["capabilities"] = json!([{"slot":0,"units":6}]);
        assert!(normalize_driver(&spec).is_err());
        spec["capabilities"] = json!(["stream"]);
        spec["command"] = json!("/private/bin");
        assert_eq!(
            normalize_driver(&spec).unwrap_err().to_string(),
            "Unknown driver field command"
        );
    }
}

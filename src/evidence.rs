//! Portable quality evidence and review gates.
//!
//! A host can persist these records next to its workflow snapshot. The kernel
//! validates their shape and provides deterministic gate evaluation without
//! knowing which harness produced the evidence.

use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const EVIDENCE_SCHEMA_VERSION: u32 = 1;
const MAX_ID: usize = 256;
const MAX_SUMMARY: usize = 4096;
const MAX_DETAILS_BYTES: usize = 64 * 1024;
const MAX_GATE_REQUIREMENTS: usize = 64;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceKind {
    Test,
    Lint,
    Review,
    Security,
    Diff,
    Model,
    Custom,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum EvidenceStatus {
    Pending,
    Passed,
    Failed,
    Unknown,
}

/// A single mapping for embedded Rust hosts and synchronous SDK checks.
/// An unknown observation cannot grant a pass.
#[derive(Serialize)]
#[serde(rename_all = "lowercase")]
enum Bucket {
    Passed,
    Pending,
    Failed,
}

impl EvidenceStatus {
    fn bucket(&self) -> Bucket {
        match self {
            Self::Pending | Self::Unknown => Bucket::Pending,
            Self::Passed => Bucket::Passed,
            Self::Failed => Bucket::Failed,
        }
    }
}

pub(crate) fn manifest() -> Value {
    use EvidenceKind::*;
    use EvidenceStatus::*;
    let mut buckets = serde_json::json!({});
    for status in [Pending, Passed, Failed, Unknown] {
        let key = serde_json::json!(status);
        buckets[key.as_str().unwrap()] = serde_json::json!(status.bucket());
    }
    serde_json::json!({
        "schemaVersion": EVIDENCE_SCHEMA_VERSION,
        "kinds": [Test, Lint, Review, Security, Diff, Model, Custom],
        "buckets": buckets,
        "maxId": MAX_ID, "maxSummary": MAX_SUMMARY,
        "maxDetailsBytes": MAX_DETAILS_BYTES, "maxRequirements": MAX_GATE_REQUIREMENTS
    })
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Evidence {
    pub schema_version: u32,
    pub id: String,
    pub kind: EvidenceKind,
    pub status: EvidenceStatus,
    pub summary: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    pub recorded_at_ms: u64,
}

impl Evidence {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.schema_version == EVIDENCE_SCHEMA_VERSION,
            "unsupported evidence schema version"
        );
        validate_text("evidence id", &self.id, MAX_ID)?;
        validate_text("evidence summary", &self.summary, MAX_SUMMARY)?;
        validate_text("evidence source", &self.source, MAX_ID)?;
        if let Some(digest) = &self.digest {
            validate_text("evidence digest", digest, MAX_ID)?;
        }
        if let Some(details) = &self.details {
            ensure!(
                serde_json::to_vec(details)?.len() <= MAX_DETAILS_BYTES,
                "evidence details exceed 64 KiB"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EvidenceGate {
    pub schema_version: u32,
    pub id: String,
    pub required_evidence: Vec<String>,
}

impl EvidenceGate {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.schema_version == EVIDENCE_SCHEMA_VERSION,
            "unsupported evidence gate schema version"
        );
        validate_text("gate id", &self.id, MAX_ID)?;
        ensure!(
            !self.required_evidence.is_empty()
                && self.required_evidence.len() <= MAX_GATE_REQUIREMENTS,
            "evidence gate must contain between 1 and 64 requirements"
        );
        let mut seen = std::collections::BTreeSet::new();
        for evidence_id in &self.required_evidence {
            validate_text("gate evidence id", evidence_id, MAX_ID)?;
            ensure!(seen.insert(evidence_id), "duplicate evidence in gate");
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GateResult {
    pub gate_id: String,
    pub passed: bool,
    pub missing: Vec<String>,
    pub pending: Vec<String>,
    pub failed: Vec<String>,
}

impl EvidenceGate {
    pub fn evaluate(&self, evidence: &BTreeMap<String, Evidence>) -> Result<GateResult> {
        self.validate()?;
        for (id, record) in evidence {
            ensure!(id == &record.id, "evidence key does not match record id");
            record.validate()?;
        }
        let mut result = GateResult {
            gate_id: self.id.clone(),
            passed: true,
            missing: Vec::new(),
            pending: Vec::new(),
            failed: Vec::new(),
        };
        for evidence_id in &self.required_evidence {
            match evidence.get(evidence_id) {
                None => result.missing.push(evidence_id.clone()),
                Some(evidence) => match evidence.status.bucket() {
                    Bucket::Passed => {}
                    Bucket::Pending => result.pending.push(evidence_id.clone()),
                    Bucket::Failed => result.failed.push(evidence_id.clone()),
                },
            }
        }
        result.passed =
            result.missing.is_empty() && result.pending.is_empty() && result.failed.is_empty();
        Ok(result)
    }
}

fn validate_text(label: &str, value: &str, max: usize) -> Result<()> {
    ensure!(
        !value.trim().is_empty() && value.len() <= max && !value.chars().any(char::is_control),
        "invalid {label}"
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn evidence(id: &str, status: EvidenceStatus) -> Evidence {
        Evidence {
            schema_version: EVIDENCE_SCHEMA_VERSION,
            id: id.into(),
            kind: EvidenceKind::Test,
            status,
            summary: format!("{id} summary"),
            source: "ci".into(),
            digest: None,
            details: None,
            recorded_at_ms: 1,
        }
    }

    #[test]
    fn evidence_cannot_be_substituted_under_another_id() {
        let gate = EvidenceGate {
            schema_version: EVIDENCE_SCHEMA_VERSION,
            id: "release".into(),
            required_evidence: vec!["security".into()],
        };
        let mut records = BTreeMap::from([(
            "security".to_owned(),
            evidence("lint", EvidenceStatus::Passed),
        )]);
        assert!(gate.evaluate(&records).is_err());
        records.insert(
            "security".into(),
            evidence("security", EvidenceStatus::Unknown),
        );
        assert_eq!(gate.evaluate(&records).unwrap().pending, ["security"]);
    }

    #[test]
    fn gate_reports_missing_pending_and_failed_evidence() {
        let gate = EvidenceGate {
            schema_version: EVIDENCE_SCHEMA_VERSION,
            id: "quality".into(),
            required_evidence: vec!["tests".into(), "review".into(), "security".into()],
        };
        let mut records = BTreeMap::new();
        records.insert("tests".into(), evidence("tests", EvidenceStatus::Passed));
        records.insert("review".into(), evidence("review", EvidenceStatus::Pending));
        let result = gate.evaluate(&records).unwrap();
        assert!(!result.passed);
        assert_eq!(result.pending, vec!["review"]);
        assert_eq!(result.missing, vec!["security"]);
        records.insert("review".into(), evidence("review", EvidenceStatus::Passed));
        records.insert(
            "security".into(),
            evidence("security", EvidenceStatus::Failed),
        );
        assert_eq!(gate.evaluate(&records).unwrap().failed, vec!["security"]);
    }

    #[test]
    fn gate_passes_only_when_all_evidence_passes() {
        let gate = EvidenceGate {
            schema_version: EVIDENCE_SCHEMA_VERSION,
            id: "delivery".into(),
            required_evidence: vec!["tests".into(), "review".into()],
        };
        let records = BTreeMap::from([
            ("tests".into(), evidence("tests", EvidenceStatus::Passed)),
            ("review".into(), evidence("review", EvidenceStatus::Passed)),
        ]);
        assert!(gate.evaluate(&records).unwrap().passed);
    }

    #[test]
    fn evidence_is_bounded_and_round_trips() {
        let record = evidence("tests", EvidenceStatus::Passed);
        record.validate().unwrap();
        let encoded = serde_json::to_vec(&record).unwrap();
        let decoded: Evidence = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(decoded, record);
        let mut invalid = record;
        invalid.details = Some(Value::String("x".repeat(MAX_DETAILS_BYTES)));
        assert!(invalid.validate().is_err());
    }
}

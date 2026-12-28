//! Portable quality evidence and review gates.
//!
//! A host can persist these records next to its workflow snapshot. The kernel
//! validates their shape and provides deterministic gate evaluation without
//! knowing which harness produced the evidence.

pub use crate::policy::contracts::EvidenceStatus;
use crate::policy::contracts::{
    self, Bucket, MAX_DETAILS_BYTES, MAX_GATE_REQUIREMENTS, MAX_ID, MAX_SUMMARY,
};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

pub const EVIDENCE_SCHEMA_VERSION: u32 = 1;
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

pub(crate) fn manifest() -> Value {
    use EvidenceKind::*;
    use EvidenceStatus::*;
    let mut buckets = serde_json::json!({});
    let mut codes = serde_json::json!({});
    for status in [Pending, Passed, Failed, Unknown] {
        let key = serde_json::json!(status);
        codes[key.as_str().unwrap()] = serde_json::json!(status as u8);
        buckets[key.as_str().unwrap()] = serde_json::json!(status.bucket());
    }
    serde_json::json!({
        "schemaVersion": EVIDENCE_SCHEMA_VERSION,
        "kinds": [Test, Lint, Review, Security, Diff, Model, Custom],
        "buckets": buckets, "codes": codes,
        "bucketNames": [Bucket::Missing, Bucket::Passed, Bucket::Pending, Bucket::Failed],
        "maxId": MAX_ID, "maxSummary": MAX_SUMMARY,
        "maxDetailsBytes": MAX_DETAILS_BYTES, "maxRequirements": MAX_GATE_REQUIREMENTS
    })
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Evidence {
    pub schema_version: u32,
    pub id: String,
    pub kind: EvidenceKind,
    pub status: EvidenceStatus,
    pub summary: String,
    pub source: String,
    #[serde(
        default,
        deserialize_with = "digest",
        skip_serializing_if = "Option::is_none"
    )]
    pub digest: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    pub recorded_at_ms: u64,
}

// Absent is permitted, an explicitly supplied digest must be a string.
fn digest<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<String>, D::Error> {
    String::deserialize(decoder).map(Some)
}

impl Evidence {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            self.schema_version == EVIDENCE_SCHEMA_VERSION,
            "unsupported evidence schema version"
        );
        validate_text("evidence id", &self.id, false)?;
        validate_text("evidence summary", &self.summary, true)?;
        validate_text("evidence source", &self.source, false)?;
        if let Some(digest) = &self.digest {
            validate_text("evidence digest", digest, false)?;
        }
        let details_len = self
            .details
            .as_ref()
            .map(serde_json::to_vec)
            .transpose()?
            .map_or(0, |bytes| bytes.len());
        ensure!(
            contracts::evidence_record(self.recorded_at_ms, details_len),
            "invalid evidence timestamp or details size"
        );
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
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
        validate_text("gate id", &self.id, false)?;
        ensure!(
            contracts::evidence_requirements(
                self.required_evidence.len(),
                self.required_evidence.len()
            ),
            "evidence gate must contain between 1 and 64 requirements"
        );
        let mut seen = std::collections::BTreeSet::new();
        for evidence_id in &self.required_evidence {
            validate_text("gate evidence id", evidence_id, false)?;
            seen.insert(evidence_id);
        }
        ensure!(
            contracts::evidence_requirements(self.required_evidence.len(), seen.len()),
            "duplicate evidence in gate"
        );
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
        let mut rows: Vec<_> = self
            .required_evidence
            .iter()
            .map(|id| evidence.get(id).map_or(0, |r| r.status as u8))
            .collect();
        result.passed = contracts::evaluate_gate(&mut rows);
        for (id, bucket) in self.required_evidence.iter().zip(rows) {
            if bucket == Bucket::Missing as u8 {
                result.missing.push(id.clone());
            } else if bucket == Bucket::Pending as u8 {
                result.pending.push(id.clone());
            } else if bucket == Bucket::Failed as u8 {
                result.failed.push(id.clone());
            }
        }
        Ok(result)
    }
}

fn validate_text(label: &str, value: &str, summary: bool) -> Result<()> {
    ensure!(
        contracts::evidence_text(
            value.len(),
            summary,
            value.trim().is_empty(),
            value.chars().any(char::is_control)
        ),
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
    fn portable_record_and_gate_reject_fields_the_sdk_cannot_represent() {
        let mut record = evidence("tests", EvidenceStatus::Passed);
        let mut wire = serde_json::json!(record);
        for field in ["digest", "extra"] {
            wire[field] = Value::Null;
            assert!(serde_json::from_value::<Evidence>(wire.clone()).is_err());
            wire.as_object_mut().unwrap().remove(field);
        }
        record.recorded_at_ms = contracts::MAX_SAFE_MS;
        assert!(record.validate().is_ok());
        record.recorded_at_ms += 1;
        assert!(record.validate().is_err());
        let unknown = serde_json::json!({
            "schemaVersion":1, "id":"g", "requiredEvidence":["tests"], "extra":true
        });
        assert!(serde_json::from_value::<EvidenceGate>(unknown).is_err());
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

//! Evaluate metadata only. The adapter holds the evidence text, arbitrary
//! detail objects and keys. Statuses are codes from the protocol manifest.
use crate::policy::contracts::{self, Bucket};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub struct Text(usize, bool, bool);
impl Text {
    fn valid(&self, summary: bool) -> bool {
        contracts::evidence_text(self.0, summary, self.1, self.2)
    }
}

#[derive(Deserialize)]
pub struct Evidence {
    valid: bool,
    at: Option<u64>,
    text: [Option<Text>; 4],
    digest: bool,
}
impl Evidence {
    pub fn check(&self) -> Result<()> {
        ensure!(self.valid, "Invalid evidence schema, kind or status");
        ensure!(
            self.at.is_some_and(|ms| ms <= contracts::MAX_SAFE_MS),
            "Invalid evidence.recordedAtMs"
        );
        for (index, key) in ["id", "summary", "source", "digest"].iter().enumerate() {
            if index == 3 && !self.digest {
                continue;
            }
            ensure!(
                self.text[index]
                    .as_ref()
                    .is_some_and(|s| s.valid(index == 1)),
                "Invalid evidence.{key}"
            );
        }
        Ok(())
    }
}

pub fn assess(mut codes: Vec<u8>) -> Value {
    let passed = contracts::evaluate_gate(&mut codes);
    let mut result = json!({"passed":passed, "missing":[],"pending":[],"failed":[]});
    for (index, bucket) in codes.iter().enumerate() {
        let key = match *bucket {
            n if n == Bucket::Passed as u8 => continue,
            n if n == Bucket::Pending as u8 => "pending",
            n if n == Bucket::Failed as u8 => "failed",
            _ => "missing",
        };
        result[key].as_array_mut().unwrap().push(index.into());
    }
    result
}

pub fn gate(
    valid: bool,
    texts: Vec<Option<Text>>,
    distinct: usize,
    id: Option<Text>,
) -> Result<()> {
    ensure!(
        valid && contracts::evidence_requirements(texts.len(), texts.len()),
        "Invalid evidence gate schema or requirements"
    );
    ensure!(
        texts
            .iter()
            .all(|item| item.as_ref().is_some_and(|text| text.valid(false))),
        "Invalid gate evidence id"
    );
    ensure!(
        contracts::evidence_requirements(texts.len(), distinct),
        "Duplicate evidence in gate"
    );
    ensure!(id.is_some_and(|text| text.valid(false)), "Invalid gate.id");
    Ok(())
}

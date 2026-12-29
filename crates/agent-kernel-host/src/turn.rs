//! The owner comes from a trusted host. A lease is an identity, not a bearer
//! credential. Only the writer which acquired a live lease may append to it.
use crate::store::{canonical, digest, id};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Lease {
    pub owner_id: String,
    pub session_id: String,
    pub run_id: String,
    pub execution_id: String,
    pub epoch: String,
}

impl Lease {
    pub fn new(owner: &str, session: &str, run: &str) -> Self {
        Self {
            owner_id: owner.into(),
            session_id: session.into(),
            run_id: run.into(),
            execution_id: Uuid::new_v4().to_string(),
            epoch: Uuid::new_v4().to_string(),
        }
    }

    /// Matches the existing lease key. runId is verified separately on lookup.
    pub fn key(&self) -> Result<String> {
        id(&self.owner_id, false)?;
        id(&self.session_id, false)?;
        id(&self.run_id, true)?;
        id(&self.execution_id, true)?;
        id(&self.epoch, false)?;
        digest(&json!([
            self.owner_id,
            self.session_id,
            self.execution_id,
            self.epoch
        ]))
    }

    pub(crate) fn encoded(&self) -> Result<String> {
        canonical(&serde_json::to_value(self)?)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub created: bool,
    pub lease: Lease,
    pub status: String,
    pub native_session_id: Option<String>,
    pub cursor: u64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Commit {
    #[serde(serialize_with = "sequence")]
    pub through: u64,
    pub cursor: u64,
    pub inserted: bool,
    pub status: String,
    pub events: Vec<Value>,
}

fn sequence<S: serde::Serializer>(n: &u64, serializer: S) -> Result<S::Ok, S::Error> {
    serializer.collect_str(n)
}

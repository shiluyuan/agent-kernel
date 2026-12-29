//! Optional read-only audit of an independently authorized complete log.
//! Never treat a public draft or its digest as a private runtime event.
use super::{SqliteStore, digest};
use crate::turn::Lease;
use agent_kernel::{
    protocol::Phase,
    recovery::{Binding, EventStore, RunLog},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::params;
use serde_json::Value;

#[derive(Debug, PartialEq, Eq)]
pub enum Audit {
    DigestsOnly,
    Incomplete,
    VerifiedClosed,
}

struct Archive(Vec<Value>);
impl EventStore for Archive {
    fn through(&self) -> u64 {
        self.0.len() as u64
    }
    fn read(&mut self, seq: u64) -> Result<Value> {
        self.0
            .get_mut(seq as usize - 1)
            .map(Value::take)
            .context("GAP")
    }
    fn append(&mut self, _: u64, _: &Value) -> Result<()> {
        bail!("READ_ONLY")
    }
}

impl SqliteStore {
    /// Closed evidence can be verified but never grants a live writer lease.
    pub async fn audit_log(&self, lease: &Lease, archive: Option<Vec<Value>>) -> Result<Audit> {
        let key = lease.key()?;
        let run = lease.run_id.clone();
        let through = self
            .read({
                let key = key.clone();
                move |db| {
                    let n: String = db.query_row(
                        "SELECT through_seq FROM ak_host_v1_runs WHERE lease_key=? AND run_id=?",
                        params![key, run],
                        |r| r.get(0),
                    )?;
                    Ok(n.parse::<u64>()?)
                }
            })
            .await?;
        let Some(facts) = archive else {
            return Ok(Audit::DigestsOnly);
        };
        if (facts.len() as u64) < through || facts.is_empty() {
            return Ok(Audit::Incomplete);
        }
        ensure!(facts.len() as u64 == through, "CONFLICT");
        let binding = Binding {
            session_id: lease.session_id.clone(),
            run_id: lease.run_id.clone(),
            execution_id: lease.execution_id.clone(),
            epoch: lease.epoch.clone(),
        };
        let (closed, hashes) = tokio::task::spawn_blocking(move || -> Result<_> {
            let hashes = facts.iter().map(digest).collect::<Result<Vec<_>>>()?;
            let log = RunLog::recover(binding, Archive(facts))?;
            Ok((log.checkpoint().phase == Phase::Closed, hashes))
        })
        .await??;
        for (page, group) in hashes.chunks(256).enumerate() {
            let key = key.clone();
            let batch = group.to_vec();
            self.read(move |db| {
                let mut stmt = db.prepare(
                    "SELECT digest FROM ak_host_v1_sources WHERE lease_key=? AND source_seq=?",
                )?;
                for (i, hash) in batch.iter().enumerate() {
                    let seq = (page * 256 + i + 1).to_string();
                    let saved: String = stmt.query_row([&key, &seq], |r| r.get(0))?;
                    ensure!(hash == &saved, "CONFLICT");
                }
                Ok(())
            })
            .await?;
        }
        Ok(if closed {
            Audit::VerifiedClosed
        } else {
            Audit::Incomplete
        })
    }
}

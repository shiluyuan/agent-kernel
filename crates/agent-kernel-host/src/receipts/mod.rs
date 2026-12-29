//! A tool claim is committed *before* dispatch. Pending and unknown are never
//! permission to retry. For writes spanning attempts, supply an authorized
//! business Effect. The downstream service must independently deduplicate that
//! key in the same transaction as its mutation and make the receipt queryable.
mod reconcile;
use crate::{
    store::{SqliteStore, active, canonical, digest, id},
    turn::Lease,
};
use agent_kernel::policy::tool::{self, Admission};
use anyhow::{Result, bail, ensure};
pub use reconcile::{EffectQuery, VerifiedEffect};
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Debug, Serialize)]
pub struct Receipt {
    pub claimed: bool,
    pub status: String,
    pub result: Option<Value>,
}

/// All fields are supplied by the trusted business owner. Authorization is an
/// immutable scope/revision reference, never an API key or bearer token.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Effect {
    pub boundary: String,
    pub effect_id: String,
    pub target: String,
    pub authorization: String,
}

impl Effect {
    /// Include this identity in the authorized downstream transaction so a
    /// later read can prove it belongs to this exact intent and owner.
    pub fn query(&self, owner: &str, tool: &str, input: &Value) -> Result<EffectQuery> {
        id(owner, false)?;
        id(tool, true)?;
        Ok(EffectQuery {
            owner_id: owner.to_owned(),
            boundary: self.boundary.clone(),
            effect_id: self.effect_id.clone(),
            intent_hash: self.intent(&digest(&json!([tool, input]))?)?,
        })
    }

    fn intent(&self, request_hash: &str) -> Result<String> {
        for field in [
            &self.boundary,
            &self.effect_id,
            &self.target,
            &self.authorization,
        ] {
            id(field, false)?;
        }
        digest(&json!([self.target, self.authorization, request_hash]))
    }
}

struct Row {
    hash: String,
    status: String,
    result: Option<String>,
}
impl Row {
    fn receipt(&self, claimed: bool) -> Result<Receipt> {
        Ok(Receipt {
            claimed,
            status: self.status.clone(),
            result: self
                .result
                .as_deref()
                .map(serde_json::from_str)
                .transpose()?,
        })
    }
}

fn row(db: &Connection, key: &str, op: &str) -> Result<Option<Row>> {
    Ok(db.query_row("SELECT request_hash,status,result FROM ak_host_v1_tools WHERE lease_key=? AND operation_id=?",
        [key,op],|r|Ok(Row{hash:r.get(0)?,status:r.get(1)?,result:r.get(2)?})).optional()?)
}

struct Source {
    key: String,
    op: String,
    intent: String,
}

fn source(db: &Connection, key: &str, op: &str) -> Result<Option<Source>> {
    Ok(db
        .query_row(
            "SELECT e.lease_key,e.operation_id,e.intent_hash FROM ak_rust_v1_effect_refs ref
        JOIN ak_rust_v1_effects e USING(owner_id,boundary,effect_id)
        WHERE ref.lease_key=? AND ref.operation_id=?",
            [key, op],
            |r| {
                Ok(Source {
                    key: r.get(0)?,
                    op: r.get(1)?,
                    intent: r.get(2)?,
                })
            },
        )
        .optional()?)
}

fn resolve(db: &Connection, owner: &str, effect: &Effect, hash: &str) -> Result<Option<Source>> {
    let intent = effect.intent(hash)?;
    let prior = db
        .query_row(
            "SELECT lease_key,operation_id,intent_hash FROM ak_rust_v1_effects
        WHERE owner_id=? AND boundary=? AND effect_id=?",
            [owner, &effect.boundary, &effect.effect_id],
            |r| {
                Ok(Source {
                    key: r.get(0)?,
                    op: r.get(1)?,
                    intent: r.get(2)?,
                })
            },
        )
        .optional()?;
    ensure!(
        prior.as_ref().is_none_or(|s| s.intent == intent),
        "CONFLICT"
    );
    Ok(prior)
}

fn claim(
    db: &Connection,
    lease: &Lease,
    op: &str,
    hash: String,
    effect: Option<&Effect>,
) -> Result<Receipt> {
    let key = lease.key()?;
    let prior = row(db, &key, op)?;
    let tracked: usize = db.query_row(
        "SELECT COUNT(*) FROM ak_host_v1_tools WHERE lease_key=?",
        [&key],
        |r| r.get(0),
    )?;
    match tool::tool_admit(
        prior.is_some(),
        prior.as_ref().is_some_and(|r| r.hash == hash),
        false,
        prior.as_ref().is_some_and(|r| r.result.is_some()),
        tracked,
    ) {
        Admission::Conflict => bail!("CONFLICT"),
        Admission::Full => bail!("TOOL_LIMIT"),
        Admission::Dispatch => (),
        _ => {
            let prior = prior.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
            match (source(db, &key, op)?, effect) {
                (None, None) => (),
                (Some(link), Some(intent)) => {
                    let original = resolve(db, &lease.owner_id, intent, &hash)?
                        .ok_or_else(|| anyhow::anyhow!("CONFLICT"))?;
                    ensure!(
                        link.key == original.key && link.op == original.op,
                        "CONFLICT"
                    );
                }
                _ => bail!("CONFLICT"),
            }
            return prior.receipt(false);
        }
    }

    let mut dispatch = true;
    let mut record = Row {
        hash,
        status: "pending".into(),
        result: None,
    };
    if let Some(e) = effect {
        if let Some(original) = resolve(db, &lease.owner_id, e, &record.hash)? {
            dispatch = false;
            record = row(db, &original.key, &original.op)?
                .ok_or_else(|| anyhow::anyhow!("MISSING_RECEIPT"))?;
            if record.status == "pending" {
                record.status = "unknown".into();
            }
        } else {
            db.execute("INSERT INTO ak_rust_v1_effects(owner_id,boundary,effect_id,intent_hash,lease_key,operation_id)
                VALUES(?,?,?,?,?,?)",params![lease.owner_id,e.boundary,e.effect_id,e.intent(&record.hash)?,key,op])?;
        }
        db.execute(
            "INSERT INTO ak_rust_v1_effect_refs(lease_key,operation_id,owner_id,boundary,effect_id)
            VALUES(?,?,?,?,?)",
            params![key, op, lease.owner_id, e.boundary, e.effect_id],
        )?;
    }
    db.execute(
        "INSERT INTO ak_host_v1_tools(lease_key,operation_id,request_hash,status,result)
        VALUES(?,?,?,?,?)",
        params![key, op, record.hash, record.status, record.result],
    )?;
    record.receipt(dispatch)
}

fn encode(status: &str, result: Option<&Value>) -> Result<Option<String>> {
    ensure!(
        matches!(
            status,
            "succeeded" | "failed" | "denied" | "cancelled" | "unknown"
        ),
        "INVALID_STATUS"
    );
    let payload = result.map(canonical).transpose()?;
    ensure!(
        payload.as_ref().is_none_or(|s| s.len() <= 512 * 1024),
        "RECEIPT_TOO_LARGE"
    );
    Ok(payload)
}

fn settle(
    db: &Connection,
    key: &str,
    op: &str,
    status: &str,
    payload: Option<&str>,
    reconcile: bool,
) -> Result<bool> {
    let prior = row(db, key, op)?.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    let same = prior.status == status && prior.result.as_deref() == payload;
    match tool::tool_settle(
        prior.status == "pending",
        prior.status == "unknown",
        reconcile,
        same,
    ) {
        0 => return Ok(false),
        1 => (),
        _ => bail!("CONFLICT"),
    }
    db.execute(
        "UPDATE ak_host_v1_tools SET status=?,result=? WHERE lease_key=? AND operation_id=?",
        params![status, payload, key, op],
    )?;
    // A later attempt can only observe this result. A mirror is never allowed
    // to originate an independent settlement or a second write.
    db.execute(
        "UPDATE ak_host_v1_tools SET status=?1,result=?2 WHERE status='unknown' AND
        (lease_key,operation_id) IN (SELECT ref.lease_key,ref.operation_id FROM ak_rust_v1_effects e
        JOIN ak_rust_v1_effect_refs ref USING(owner_id,boundary,effect_id)
        WHERE e.lease_key=?3 AND e.operation_id=?4)",
        params![status, payload, key, op],
    )?;
    Ok(true)
}

impl SqliteStore {
    /// Execution-scoped only. Use claim_effect for any cross-attempt writes.
    pub async fn claim_tool(
        &self,
        lease: &Lease,
        operation_id: &str,
        tool: &str,
        input: &Value,
    ) -> Result<Receipt> {
        self.reserve_tool(lease, operation_id, tool, input, None)
            .await
    }

    pub async fn claim_effect(
        &self,
        lease: &Lease,
        operation_id: &str,
        tool: &str,
        input: &Value,
        effect: &Effect,
        authorized: bool,
    ) -> Result<Receipt> {
        ensure!(authorized, "DENIED");
        self.reserve_tool(lease, operation_id, tool, input, Some(effect))
            .await
    }

    async fn reserve_tool(
        &self,
        lease: &Lease,
        operation_id: &str,
        tool: &str,
        input: &Value,
        effect: Option<&Effect>,
    ) -> Result<Receipt> {
        id(operation_id, true)?;
        id(tool, true)?;
        let lease = lease.clone();
        let op = operation_id.to_owned();
        let hash = digest(&json!([tool, input]))?;
        let effect = effect.cloned();
        self.write(true, move |db, writer| {
            active(db, writer, &lease)?;
            claim(db, &lease, &op, hash, effect.as_ref())
        })
        .await
    }

    pub async fn settle_tool(
        &self,
        lease: &Lease,
        operation_id: &str,
        status: &str,
        result: Option<&Value>,
    ) -> Result<bool> {
        id(operation_id, true)?;
        let lease = lease.clone();
        let op = operation_id.to_owned();
        let payload = encode(status, result)?;
        let status = status.to_owned();
        self.write(true, move |db, writer| {
            active(db, writer, &lease)?;
            let key = lease.key()?;
            ensure!(
                source(db, &key, &op)?.is_none_or(|s| s.key == key && s.op == op),
                "DENIED"
            );
            settle(db, &key, &op, &status, payload.as_deref(), false)
        })
        .await
    }

    pub async fn tool_receipt(&self, lease: &Lease, operation_id: &str) -> Result<Option<Receipt>> {
        id(operation_id, true)?;
        let key = lease.key()?;
        let op = operation_id.to_owned();
        let run = lease.run_id.clone();
        self.read(move |db| {
            let matches: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ak_host_v1_runs WHERE lease_key=? AND run_id=?)",
                params![key, run],
                |r| r.get(0),
            )?;
            if !matches {
                return Ok(None);
            }
            row(db, &key, &op)?.map(|r| r.receipt(false)).transpose()
        })
        .await
    }
}

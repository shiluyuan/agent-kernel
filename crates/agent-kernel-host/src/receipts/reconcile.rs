//! Read-only business lookup. No dispatch callback is available on this path.
//! The lookup happens outside SQLite. Revalidate the lease and claim on return.
use super::*;
use std::{future::Future, time::Duration};

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EffectQuery {
    pub owner_id: String,
    pub boundary: String,
    pub effect_id: String,
    pub intent_hash: String,
}

/// Return only an authoritative result read from the business service. An
/// absent result, timeout or failed request leaves the original claim frozen.
pub struct VerifiedEffect {
    pub query: EffectQuery,
    pub status: String,
    pub result: Value,
}

fn check(
    db: &Connection,
    lease: &Lease,
    op: &str,
    effect: &Effect,
) -> Result<(EffectQuery, Source)> {
    let key = lease.key()?;
    let record = row(db, &key, op)?.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    let original = resolve(db, &lease.owner_id, effect, &record.hash)?
        .ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    let link = source(db, &key, op)?.ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
    ensure!(
        link.key == original.key && link.op == original.op,
        "CONFLICT"
    );
    let query = EffectQuery {
        owner_id: lease.owner_id.clone(),
        boundary: effect.boundary.clone(),
        effect_id: effect.effect_id.clone(),
        intent_hash: original.intent.clone(),
    };
    Ok((query, original))
}

impl SqliteStore {
    /// A new lease must first call claim_effect with its own operation ID and
    /// the original stable business identity. This never transfers dispatch rights.
    pub async fn reconcile_effect<F, Fut>(
        &self,
        lease: &Lease,
        operation_id: &str,
        effect: &Effect,
        authorized: bool,
        lookup: F,
    ) -> Result<Receipt>
    where
        F: FnOnce(EffectQuery) -> Fut,
        Fut: Future<Output = Result<Option<VerifiedEffect>>>,
    {
        ensure!(authorized, "DENIED");
        id(operation_id, true)?;
        let lease = lease.clone();
        let op = operation_id.to_owned();
        let effect = effect.clone();
        let (query, prior) = self
            .write(true, {
                let (lease, op, effect) = (lease.clone(), op.clone(), effect.clone());
                move |db, writer| {
                    active(db, writer, &lease)?;
                    let (query, source) = check(db, &lease, &op, &effect)?;
                    let prior = row(db, &source.key, &source.op)?
                        .ok_or_else(|| anyhow::anyhow!("NOT_FOUND"))?;
                    Ok((query, prior.receipt(false)?))
                }
            })
            .await?;
        if prior.status != "unknown" {
            return Ok(prior);
        }
        let Ok(Ok(Some(verified))) =
            tokio::time::timeout(Duration::from_secs(30), lookup(query.clone())).await
        else {
            return Ok(prior);
        };
        ensure!(verified.query == query, "CONFLICT");
        if verified.status == "unknown" {
            return Ok(prior);
        }
        let payload = encode(&verified.status, Some(&verified.result))?;
        self.write(true, move |db, writer| {
            active(db, writer, &lease)?;
            let (current, source) = check(db, &lease, &op, &effect)?;
            ensure!(current == query, "CONFLICT");
            settle(
                db,
                &source.key,
                &source.op,
                &verified.status,
                payload.as_deref(),
                true,
            )?;
            Ok(Receipt {
                claimed: false,
                status: verified.status,
                result: Some(verified.result),
            })
        })
        .await
    }

    /// Trusted, execution-scoped receipt reconciliation. Cross-attempt effects
    /// always require the independent business identity and lookup above.
    pub async fn reconcile_tool(
        &self,
        holder: &Lease,
        original: &Lease,
        operation_id: &str,
        status: &str,
        result: &Value,
        authorized: bool,
    ) -> Result<bool> {
        ensure!(
            authorized
                && holder.owner_id == original.owner_id
                && holder.session_id == original.session_id,
            "DENIED"
        );
        ensure!(status != "unknown", "INVALID_STATUS");
        id(operation_id, true)?;
        let payload = encode(status, Some(result))?;
        let key = original.key()?;
        let run = original.run_id.clone();
        let holder = holder.clone();
        let status = status.to_owned();
        let op = operation_id.to_owned();
        self.write(true, move |db, writer| {
            active(db, writer, &holder)?;
            let known: bool = db.query_row(
                "SELECT EXISTS(SELECT 1 FROM ak_host_v1_runs WHERE lease_key=? AND run_id=?)",
                params![key, run],
                |r| r.get(0),
            )?;
            ensure!(known && source(db, &key, &op)?.is_none(), "DENIED");
            settle(db, &key, &op, &status, payload.as_deref(), true)
        })
        .await
    }
}

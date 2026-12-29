//! Only published choices can be selected. A submitted answer is not evidence
//! that the Worker accepted it. Resolution or expiry retires the offer.
use super::{SqliteStore, active, digest, id};
use crate::turn::Lease;
use agent_kernel::policy::contracts::{self, QUESTION_KINDS};
use anyhow::{Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::Value;
use std::collections::BTreeSet;

fn valid_answer(offer: &Value, answer: &Value) -> Result<()> {
    let data = &offer["data"];
    if offer["type"] == "approval.requested" {
        ensure!(
            answer.is_string()
                && data["options"]
                    .as_array()
                    .is_some_and(|options| options.iter().any(|o| o["id"] == *answer)),
            "DENIED"
        );
        return Ok(());
    }
    let (Some(questions), Some(answers)) = (data["questions"].as_array(), answer.as_object())
    else {
        bail!("INVALID_INPUT")
    };
    ensure!(
        answers
            .keys()
            .all(|key| questions.iter().any(|q| q["id"] == *key)),
        "DENIED"
    );
    for q in questions {
        let kind = QUESTION_KINDS
            .iter()
            .position(|k| q["kind"] == *k)
            .ok_or_else(|| anyhow::anyhow!("INVALID_INPUT"))?;
        let (shape, values) = match answers.get(q["id"].as_str().unwrap_or("")) {
            None => (0, Vec::new()),
            Some(Value::String(s)) => (1, vec![s.as_str()]),
            Some(Value::Array(a)) => (
                2,
                a.iter()
                    .map(|v| v.as_str().ok_or_else(|| anyhow::anyhow!("INVALID_INPUT")))
                    .collect::<Result<_>>()?,
            ),
            _ => bail!("INVALID_INPUT"),
        };
        let distinct = values.iter().collect::<BTreeSet<_>>().len() == values.len();
        let offered = values.iter().all(|v| {
            q["options"]
                .as_array()
                .is_some_and(|choices| choices.iter().any(|o| o["id"] == *v))
        });
        let nonempty = if shape == 1 {
            !values[0].trim().is_empty()
        } else {
            !values.is_empty()
        };
        ensure!(
            contracts::answer_check(
                kind,
                q["required"] == true,
                shape,
                nonempty,
                distinct,
                offered
            ) == 2,
            "DENIED"
        );
    }
    Ok(())
}

fn lookup(db: &Connection, lease: &Lease, request: &str) -> Result<Value> {
    let payload: Option<String> = db
        .query_row(
            "SELECT e.payload FROM ak_rust_v1_offers o
        JOIN ak_host_v1_events e ON e.seq=o.cursor AND e.owner_id=? AND e.session_id=?
        WHERE o.lease_key=? AND o.request_id=? AND o.active=1",
            params![lease.owner_id, lease.session_id, lease.key()?, request],
            |r| r.get(0),
        )
        .optional()?;
    let Some(payload) = payload else {
        bail!("DENIED")
    };
    let offer: Value = serde_json::from_str(&payload)?;
    ensure!(
        offer["runId"] == lease.run_id && offer["data"]["requestId"] == request,
        "CONFLICT"
    );
    Ok(offer)
}

pub(super) fn observe(
    db: &Connection,
    lease: &Lease,
    kind: &str,
    data: &Value,
    cursor: u64,
) -> Result<()> {
    let request = data["requestId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("INVALID_INPUT"))?;
    let key = lease.key()?;
    let (family, action) = kind
        .split_once('.')
        .ok_or_else(|| anyhow::anyhow!("INVALID_INPUT"))?;
    let existing: Option<(String, bool, Option<String>)> = db
        .query_row(
            "SELECT kind,active,answer_hash FROM ak_rust_v1_offers
        WHERE lease_key=? AND request_id=?",
            params![key, request],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .optional()?;
    let pending = existing
        .as_ref()
        .is_some_and(|(k, active, _)| k == family && *active);
    if action == "requested" {
        ensure!(
            contracts::approval_valid(true, pending) && existing.is_none(),
            "approval_request_duplicate"
        );
        db.execute(
            "INSERT INTO ak_rust_v1_offers(lease_key,request_id,kind,cursor) VALUES(?,?,?,?)",
            params![key, request, family, cursor],
        )?;
    } else {
        ensure!(
            contracts::approval_valid(false, pending),
            "approval_request_missing"
        );
        if action != "expired" {
            let offer = lookup(db, lease, request)?;
            let answer = if family == "approval" {
                &data["optionId"]
            } else {
                &data["answers"]
            };
            valid_answer(&offer, answer)?;
            if let Some((_, _, Some(submitted))) = existing {
                ensure!(digest(answer)? == submitted, "CONFLICT");
            }
        }
        db.execute(
            "UPDATE ak_rust_v1_offers SET active=0 WHERE lease_key=? AND request_id=?",
            params![key, request],
        )?;
    }
    Ok(())
}

impl SqliteStore {
    /// After rechecking the caller's current rights, reserve a single delivery.
    /// A false result is an idempotent retry, not permission to send it again.
    pub async fn claim_decision(
        &self,
        lease: &Lease,
        request_id: &str,
        client_request_id: &str,
        answer: &Value,
        authorized: bool,
    ) -> Result<bool> {
        ensure!(authorized, "DENIED");
        id(request_id, true)?;
        id(client_request_id, true)?;
        let lease = lease.clone();
        let request = request_id.to_owned();
        let client = client_request_id.to_owned();
        let answer = answer.clone();
        let hash = digest(&answer)?;
        self.write(true, move |db, writer| {
            active(db, writer, &lease)?;
            let key = lease.key()?;
            let previous: Option<(String, String)> = db
                .query_row(
                    "SELECT request_id,answer_hash FROM ak_rust_v1_offers
                WHERE lease_key=? AND client_id=?",
                    params![key, client],
                    |r| Ok((r.get(0)?, r.get(1)?)),
                )
                .optional()?;
            if let Some((prior, prior_hash)) = previous {
                ensure!(prior == request && prior_hash == hash, "CONFLICT");
                return Ok(false);
            }
            let offer = lookup(db, &lease, &request)?;
            valid_answer(&offer, &answer)?;
            let changed = db.execute(
                "UPDATE ak_rust_v1_offers SET client_id=?,answer_hash=?
                WHERE lease_key=? AND request_id=? AND active=1 AND client_id IS NULL",
                params![client, hash, key, request],
            )?;
            ensure!(changed == 1, "BUSY");
            Ok(true)
        })
        .await
    }
}

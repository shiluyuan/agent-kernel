use super::{SqliteStore, active, decisions, history::append, leases, values::digest_frame};
use crate::{
    continuation,
    turn::{Commit, Lease},
};
use agent_kernel::{
    decisions::ledger,
    policy::contracts::{self, PHASES},
    protocol::{self, Phase},
};
use anyhow::{Context, Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// Private frames never flow into history via a catch-all branch.
fn project(kind: &str, data: &Value, run: &Value) -> Option<Value> {
    let (name, public) = match kind {
        "message.delta" | "message.completed"
            if data["role"] == "assistant"
                && data["phase"] != "commentary"
                && data["text"] != "" =>
        {
            (kind, data.clone())
        }
        "reasoning.delta" | "reasoning.completed"
            if data["visibility"] == "public-summary" && data["text"] != "" =>
        {
            (kind, data.clone())
        }
        "approval.requested"
        | "approval.resolved"
        | "approval.expired"
        | "interaction.requested"
        | "interaction.expired"
        | "activity.snapshot"
        | "activity.delta"
        | "prompt.injection"
        | "usage.observed" => (kind, data.clone()),
        "tool.started" => (kind, json!({"callId":data["callId"],"name":data["name"]})),
        "tool.completed" => (
            kind,
            json!({"callId":data["callId"],"status":data["status"]}),
        ),
        "interaction.answered" => (kind, json!({"requestId":data["requestId"]})),
        "input.receipt" => (
            kind,
            json!({"clientRequestId":data["clientRequestId"],"state":data["state"]}),
        ),
        "diagnostic" => (
            "run.diagnostic",
            json!({"code":data["code"],"severity":data["severity"]}),
        ),
        "capabilities.updated" => ("run.capabilities", json!({"enabled":data["enabled"]})),
        _ => return None,
    };
    Some(json!({"runId":run,"type":name,"data":public}))
}

struct State {
    through: u64,
    phase: Phase,
    outcome: Option<String>,
    bound: Option<String>,
    incomplete: bool,
    status: String,
    cursor: u64,
}

fn load(db: &Connection, lease: &Lease, writer: &str) -> Result<State> {
    let mut stmt=db.prepare("SELECT r.through_seq,t.phase,t.native_outcome,t.bound_id,t.incomplete,r.status,s.cursor_seq
        FROM ak_rust_v1_turn t JOIN ak_host_v1_runs r ON r.lease_key=t.lease_key
        JOIN ak_host_v1_sessions s ON s.owner_id=r.owner_id AND s.session_id=r.session_id
        WHERE t.lease_key=? AND r.run_id=? AND t.writer=?")?;
    let mut rows = stmt.query(params![lease.key()?, lease.run_id, writer])?;
    let row = rows.next()?.context("STALE_LEASE")?;
    Ok(State {
        through: row.get::<_, String>(0)?.parse()?,
        phase: *PHASES
            .get(row.get::<_, usize>(1)?)
            .context("INVALID_PHASE")?,
        outcome: row.get(2)?,
        bound: row.get(3)?,
        incomplete: row.get(4)?,
        status: row.get(5)?,
        cursor: row.get(6)?,
    })
}

// A missing activity baseline is not a license to guess the state. Consume
// its source sequence, report the gap, and wait for a newer snapshot.
enum Revision {
    Publish,
    Stale,
    MissingBaseline,
}

fn revision(db: &Connection, key: &str, kind: &str, data: &Value) -> Result<Revision> {
    let (family, entity) = match kind {
        "activity.snapshot" | "activity.delta" => ("activity", &data["activityId"]),
        "usage.observed" => ("usage", &data["observationId"]),
        _ => return Ok(Revision::Publish),
    };
    let entity = entity.as_str().context("INVALID_INPUT")?;
    let rev = data["revision"].as_u64().context("INVALID_INPUT")?;
    let previous: Option<u64> = db
        .query_row(
            "SELECT revision FROM ak_rust_v1_revisions
        WHERE lease_key=? AND kind=? AND entity=?",
            params![key, family, entity],
            |r| r.get(0),
        )
        .optional()?;
    if previous.is_some_and(|p| rev <= p) {
        return Ok(Revision::Stale);
    }
    if kind == "activity.delta" && data["baseRevision"].as_u64() != previous {
        return Ok(Revision::MissingBaseline);
    }
    db.execute(
        "INSERT INTO ak_rust_v1_revisions(lease_key,kind,entity,revision) VALUES(?,?,?,?)
        ON CONFLICT(lease_key,kind,entity) DO UPDATE SET revision=excluded.revision",
        params![key, family, entity, rev],
    )?;
    Ok(Revision::Publish)
}

fn validate(fact: &Value, lease: &Lease) -> Result<u64> {
    ensure!(protocol::runtime(fact), "INVALID_EVENT");
    ensure!(
        fact["sessionId"] == lease.session_id
            && fact["executionId"] == lease.execution_id
            && fact["epoch"] == lease.epoch
            && (fact["scope"] == "session" || fact["runId"] == lease.run_id),
        "STALE_LEASE"
    );
    let seq = fact["runtimeSequence"]
        .as_str()
        .context("INVALID_SEQUENCE")?;
    seq.parse().context("INVALID_SEQUENCE")
}

impl State {
    /// Derive the next checkpoint without publishing it. Online validation
    /// uses the same phase and close rules as recovery::RunLog.
    fn reduce(&mut self, kind: &str, data: &Value, scope: &Value) -> Result<()> {
        self.phase = ledger::transition(self.phase, self.outcome.as_deref(), kind, data)?;
        match kind {
            "run.native_ended" => self.outcome = data["outcome"].as_str().map(str::to_owned),
            "run.closed" => {
                self.status = ledger::terminal(
                    &data["outcome"],
                    data["cleanup"] == "confirmed",
                    self.incomplete,
                )
                .into();
            }
            "runtime.session_bound" => {
                let candidate = data["nativeSessionId"].as_str().context("INVALID_INPUT")?;
                ensure!(
                    self.bound.as_deref().is_none_or(|id| id == candidate),
                    "CONFLICT"
                );
                self.bound = Some(candidate.to_owned());
            }
            "diagnostic" if *scope == "run" => {
                self.incomplete |= data["code"].as_str().is_some_and(ledger::incomplete);
            }
            _ => (),
        }
        Ok(())
    }

    fn publish(self, inserted: bool, events: Vec<Value>) -> Commit {
        Commit {
            through: self.through,
            cursor: self.cursor,
            inserted,
            status: self.status,
            events,
        }
    }
}

fn apply(
    db: &Connection,
    writer: &str,
    lease: &Lease,
    fact: &Value,
    seq: u64,
    hash: &str,
) -> Result<Commit> {
    let key = lease.key()?;
    let mut state = load(db, lease, writer)?;
    if state.status == "running" || state.phase != Phase::Closed {
        active(db, writer, lease)?;
    }
    match contracts::event_sequence(seq, state.through, false) {
        1 => {
            let prior: Option<String> = db
                .query_row(
                    "SELECT digest FROM ak_host_v1_sources WHERE lease_key=? AND source_seq=?",
                    params![key, seq.to_string()],
                    |r| r.get(0),
                )
                .optional()?;
            ensure!(prior.as_deref() == Some(hash), "CONFLICT");
            return Ok(state.publish(false, vec![]));
        }
        2 => (),
        _ => bail!("GAP"),
    }
    let kind = fact["type"].as_str().context("INVALID_EVENT")?;
    let data = &fact["data"];
    state.reduce(kind, data, &fact["scope"])?;
    state.through = seq;
    if kind == "runtime.session_bound" {
        continuation::check_bound(db, lease, state.bound.as_deref().context("INVALID_INPUT")?)?;
    }
    if matches!(kind, "tool.started" | "tool.completed") {
        let call = data["callId"].as_str().context("INVALID_INPUT")?;
        let sql = if kind == "tool.started" || data["status"] == "unknown" {
            "INSERT OR IGNORE INTO ak_rust_v1_observed(lease_key,call_id) VALUES(?,?)"
        } else {
            "DELETE FROM ak_rust_v1_observed WHERE lease_key=? AND call_id=?"
        };
        db.execute(sql, [&key, call])?;
    }

    db.execute(
        "INSERT INTO ak_host_v1_sources(lease_key,source_seq,digest) VALUES(?,?,?)",
        params![key, seq.to_string(), hash],
    )?;
    db.execute(
        "UPDATE ak_host_v1_runs SET through_seq=? WHERE lease_key=?",
        params![seq.to_string(), key],
    )?;
    db.execute(
        "UPDATE ak_rust_v1_turn SET phase=?,native_outcome=?,bound_id=?,incomplete=?
        WHERE lease_key=?",
        params![
            state.phase as u32,
            state.outcome,
            state.bound,
            state.incomplete,
            key
        ],
    )?;
    let mut events = Vec::new();
    if state.phase == Phase::Closed {
        let event = leases::close(
            db,
            lease,
            &mut state.cursor,
            &state.status,
            data["cleanup"] == "confirmed",
            state.bound.as_deref(),
        )?;
        state.status = event["data"]["status"]
            .as_str()
            .context("INVALID_STATUS")?
            .into();
        events.push(event);
    } else {
        let draft = match revision(db, &key, kind, data)? {
            Revision::Publish => project(kind, data, &fact["runId"]),
            Revision::Stale => None,
            Revision::MissingBaseline => Some(json!({
                "type":"run.diagnostic","runId":fact["runId"],
                "data":{"severity":"warning","code":"activity.snapshot_required","activityId":data["activityId"]}
            })),
        };
        if let Some(draft) = draft {
            events.push(append(db, lease, &mut state.cursor, draft)?);
        }
        if ledger::offer(kind).is_some() {
            decisions::observe(db, lease, kind, data, state.cursor)?;
        }
        leases::touch(db, lease, Some(state.cursor))?;
    }
    Ok(state.publish(true, events))
}

impl SqliteStore {
    /// The caller must request replay on GAP. A failed write, interrupted
    /// response or lost lease never advances the caller's ACK watermark.
    pub async fn commit(&self, lease: &Lease, fact: &Value) -> Result<Commit> {
        let seq = validate(fact, lease)?;
        let hash = digest_frame(fact)?;
        let lease = lease.clone();
        let fact = fact.clone();
        self.write(false, move |db, writer| {
            apply(db, writer, &lease, &fact, seq, &hash)
        })
        .await
    }
}

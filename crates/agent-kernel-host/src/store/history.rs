use super::{SqliteStore, canonical, id};
use crate::turn::Lease;
use agent_kernel::policy::contracts::MAX_SAFE_MS;
use anyhow::{Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
pub struct History {
    pub events: Vec<Value>,
    pub cursor: u64,
    pub latest: u64,
    pub active: Option<Lease>,
}

fn envelope(session: &str, sequence: u64, mut draft: Value) -> Result<Value> {
    ensure!(draft["type"].is_string(), "INVALID_PROJECTION");
    draft["sequence"] = sequence.into();
    draft["sessionId"] = session.into();
    draft["version"] = 1.into();
    draft["id"] = format!("{session}.{sequence}").into();
    Ok(draft)
}

pub(super) fn append(
    db: &Connection,
    lease: &Lease,
    cursor: &mut u64,
    mut draft: Value,
) -> Result<Value> {
    ensure!(*cursor < MAX_SAFE_MS, "CURSOR_OVERFLOW");
    *cursor += 1;
    let now: String = db.query_row("SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now')", [], |r| {
        r.get(0)
    })?;
    draft["createdAt"] = now.into();
    let payload = canonical(&draft)?;
    db.execute(
        "INSERT INTO ak_host_v1_events(owner_id,session_id,seq,payload) VALUES(?,?,?,?)",
        params![lease.owner_id, lease.session_id, *cursor, payload],
    )?;
    envelope(&lease.session_id, *cursor, draft)
}

impl SqliteStore {
    /// Host-only read. Authenticate owner and session before exposing projections.
    pub async fn history(
        &self,
        owner: &str,
        session: &str,
        after: u64,
        limit: u32,
    ) -> Result<History> {
        id(owner, false)?;
        id(session, false)?;
        ensure!((1..=10000).contains(&limit), "INVALID_INPUT");
        let (owner, session) = (owner.to_owned(), session.to_owned());
        self.read(move |db| {
            let (latest, active): (u64, Option<String>) = db.query_row(
                "SELECT cursor_seq,active_lease FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?",
                [&owner,&session], |r| Ok((r.get(0)?,r.get(1)?))).optional()?.unwrap_or_default();
            ensure!(after <= latest && latest <= MAX_SAFE_MS, "BAD_CURSOR");
            let mut stmt = db.prepare("SELECT seq,payload FROM ak_host_v1_events
                WHERE owner_id=? AND session_id=? AND seq>? ORDER BY seq LIMIT ?")?;
            let mut rows = stmt.query(params![owner,session,after,limit])?;
            let mut events = Vec::new();
            let mut bytes = 0;
            let mut cursor = after;
            while let Some(row) = rows.next()? {
                let seq: u64 = row.get(0)?;
                ensure!(seq == cursor+1 && seq <= latest, "GAP");
                let payload: String = row.get(1)?;
                if !events.is_empty() && bytes+payload.len() > 4*1024*1024 { break; }
                bytes += payload.len();
                events.push(envelope(&session,seq,serde_json::from_str(&payload)?)?);
                cursor = seq;
            }
            if cursor < latest && events.len() < limit as usize {
                // A byte-limited page can end early, missing data cannot.
                let exists: bool = db.query_row("SELECT EXISTS(SELECT 1 FROM ak_host_v1_events
                    WHERE owner_id=? AND session_id=? AND seq=?)",
                    params![owner,session,cursor+1], |r| r.get(0))?;
                ensure!(exists, "GAP");
            }
            Ok(History { events, cursor, latest, active: active.map(|s| serde_json::from_str(&s)).transpose()? })
        }).await
    }

    pub async fn sessions(&self, owner: &str) -> Result<Vec<Value>> {
        id(owner, false)?;
        let owner = owner.to_owned();
        self.read(move |db| {
            let mut stmt = db.prepare(
                "SELECT session_id,title,cursor_seq,active_lease
                FROM ak_host_v1_sessions WHERE owner_id=? ORDER BY touched DESC,session_id",
            )?;
            let mut rows = stmt.query([owner])?;
            let mut result = Vec::new();
            while let Some(r) = rows.next()? {
                let lease: Option<String> = r.get(3)?;
                let active = lease
                    .map(|s| serde_json::from_str::<Lease>(&s))
                    .transpose()?;
                result.push(
                    json!({"sessionId":r.get::<_,String>(0)?, "title":r.get::<_,String>(1)?,
                    "cursor":r.get::<_,u64>(2)?, "active":active}),
                );
            }
            Ok(result)
        })
        .await
    }
}

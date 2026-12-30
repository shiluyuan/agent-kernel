use super::{SqliteStore, digest, history::append, id};
use crate::{
    continuation,
    turn::{Claim, Lease},
};
use anyhow::{Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

/// Read the clock after SQLite acquires the write lock.
pub(crate) fn now(db: &Connection) -> Result<i64> {
    Ok(db.query_row(
        "SELECT CAST(unixepoch('subsec')*1000 AS INTEGER)",
        [],
        |r| r.get(0),
    )?)
}

/// Both the durable lease and the private writer generation must match. The
/// latter is absent on old JS leases even when their full identity is known.
pub(crate) fn active(db: &Connection, writer: &str, lease: &Lease) -> Result<u64> {
    let cursor = db
        .query_row(
            "SELECT cursor_seq FROM ak_host_v1_sessions s
        JOIN ak_rust_v1_turn t ON t.lease_key=? AND t.writer=?
        JOIN ak_host_v1_runs r ON r.lease_key=t.lease_key AND r.status='running'
        WHERE s.owner_id=? AND s.session_id=? AND s.active_lease=?
        AND s.touched+s.lease_ms>?",
            params![
                lease.key()?,
                writer,
                lease.owner_id,
                lease.session_id,
                lease.encoded()?,
                now(db)?
            ],
            |r| r.get(0),
        )
        .optional()?;
    cursor.ok_or_else(|| anyhow::anyhow!("STALE_LEASE"))
}

fn existing(
    db: &Connection,
    lease: &Lease,
    request: &str,
    hash: &str,
    route: Option<&str>,
) -> Result<Option<Claim>> {
    let mut stmt = db.prepare("SELECT r.input_hash,r.run_id,r.execution_id,r.epoch,r.status,
        t.start_cursor,t.route FROM ak_host_v1_runs r LEFT JOIN ak_rust_v1_turn t ON r.lease_key=t.lease_key
        WHERE r.owner_id=? AND r.session_id=? AND r.request_id=?")?;
    let mut rows = stmt.query(params![lease.owner_id, lease.session_id, request])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    ensure!(
        row.get::<_, String>(0)? == hash && row.get::<_, Option<String>>(6)?.as_deref() == route,
        "CONFLICT"
    );
    let lease = Lease {
        run_id: row.get(1)?,
        execution_id: row.get(2)?,
        epoch: row.get(3)?,
        ..lease.clone()
    };
    Ok(Some(Claim {
        created: false,
        lease,
        status: row.get(4)?,
        cursor: row.get::<_, Option<u64>>(5)?.unwrap_or(0),
        native_session_id: None,
    }))
}

impl SqliteStore {
    pub async fn begin(&self, lease: &Lease, request_id: &str, input: &Value) -> Result<Claim> {
        self.begin_with(lease, request_id, input, 60_000, None)
            .await
    }

    /// Pass the whole immutable intent for idempotency, not just display text.
    /// A duplicate claim is never permission to launch a second execution.
    pub async fn begin_with(
        &self,
        lease: &Lease,
        request_id: &str,
        input: &Value,
        lease_ms: u64,
        route: Option<&str>,
    ) -> Result<Claim> {
        let token = lease.key()?;
        id(request_id, false)?;
        ensure!((1..=86_400_000).contains(&lease_ms), "INVALID_INPUT");
        ensure!(
            input.is_object()
                || input.is_array()
                || input.as_str().is_some_and(|s| !s.trim().is_empty()),
            "INVALID_INPUT"
        );
        let hash = digest(input)?;
        let title: String = input
            .as_str()
            .unwrap_or_default()
            .trim()
            .chars()
            .filter(|&c| c != '\0')
            .take(50)
            .collect();
        let lease = lease.clone();
        let request = request_id.to_owned();
        let route = route.map(str::to_owned);
        self.write(false,move |db,writer| {
            if let Some(prior) = existing(db,&lease,&request,&hash,route.as_deref())? {return Ok(prior)}
            db.execute("INSERT INTO ak_host_v1_sessions(owner_id,session_id,title,touched) VALUES(?,?,?,?)
                ON CONFLICT(owner_id,session_id) DO NOTHING",params![lease.owner_id,lease.session_id,title,now(db)?])?;
            let (cursor,busy,legacy):(u64,bool,bool) = db.query_row("SELECT cursor_seq,active_lease IS NOT NULL,native_id IS NOT NULL
                FROM ak_host_v1_sessions WHERE owner_id=? AND session_id=?", [&lease.owner_id,&lease.session_id],
                |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            ensure!(!busy,"BUSY");
            let native_session_id=continuation::reserve(db,&lease,route.as_deref(),cursor,legacy)?;
            let inserted=db.execute("INSERT INTO ak_host_v1_runs(lease_key,owner_id,session_id,run_id,execution_id,epoch,request_id,input_hash,status)
                VALUES(?,?,?,?,?,?,?,?,'running') ON CONFLICT DO NOTHING",
                params![token,lease.owner_id,lease.session_id,lease.run_id,lease.execution_id,lease.epoch,request,hash])?;
            ensure!(inserted==1,"CONFLICT");
            db.execute("INSERT INTO ak_rust_v1_turn(lease_key,writer,start_cursor,route) VALUES(?,?,?,?)",
                params![token,writer,cursor,route])?;
            db.execute("UPDATE ak_host_v1_sessions SET active_lease=?,lease_ms=?,touched=? WHERE owner_id=? AND session_id=?",
                params![lease.encoded()?,lease_ms,now(db)?,lease.owner_id,lease.session_id])?;
            Ok(Claim {created:true,lease,status:"running".into(),native_session_id,cursor})
        }).await
    }

    pub async fn heartbeat(&self, lease: &Lease) -> Result<()> {
        let lease = lease.clone();
        self.write(true, move |db, writer| {
            active(db, writer, &lease)?;
            touch(db, &lease, None)
        })
        .await
    }

    /// Record loss without fabricating a Worker run.closed.
    pub async fn finish(&self, lease: &Lease, status: &str) -> Result<bool> {
        self.finish_host(lease, status, false).await
    }

    /// Only for a trusted rejection *before* attempted dispatch. Missing
    /// events after a failed send do not prove the Worker received no input.
    pub async fn reject_before_dispatch(&self, lease: &Lease, status: &str) -> Result<bool> {
        ensure!(matches!(status, "failed" | "cancelled"), "INVALID_INPUT");
        self.finish_host(lease, status, true).await
    }

    async fn finish_host(&self, lease: &Lease, status: &str, unsent: bool) -> Result<bool> {
        ensure!(
            matches!(status, "succeeded" | "failed" | "cancelled" | "interrupted"),
            "INVALID_INPUT"
        );
        let lease = lease.clone();
        let status = status.to_owned();
        self.write(true, move |db, writer| {
            let key = lease.key()?;
            let previous: Option<String> = db
                .query_row(
                    "SELECT r.status FROM ak_host_v1_runs r
                 JOIN ak_rust_v1_turn t ON r.lease_key=t.lease_key
                 WHERE r.lease_key=? AND r.run_id=? AND t.writer=?",
                    params![key, lease.run_id, writer],
                    |r| r.get(0),
                )
                .optional()?;
            if previous.as_deref() == Some(&status) {
                return Ok(false);
            }
            let mut cursor = active(db, writer, &lease)?;
            if unsent {
                let empty: bool = db.query_row(
                    "SELECT through_seq='0' AND NOT EXISTS(
                         SELECT 1 FROM ak_host_v1_tools WHERE lease_key=?1
                     ) FROM ak_host_v1_runs WHERE lease_key=?1",
                    [key],
                    |r| r.get(0),
                )?;
                ensure!(empty, "CONFLICT");
            }
            close(db, &lease, &mut cursor, &status, unsent, None)?;
            Ok(true)
        })
        .await
    }

    /// Sweep a bounded page per transaction. Recheck TTL using each writer's
    /// duration and use the default only for pre-duration legacy rows.
    pub async fn recover(&self) -> Result<Vec<Lease>> {
        self.recover_scope(None).await
    }

    pub(crate) async fn recover_scope(&self, scope: Option<&str>) -> Result<Vec<Lease>> {
        let mut recovered = Vec::new();
        loop {
            let owner = scope.map(str::to_owned);
            let batch = self.write(false,move |db,_| {
                let mut stmt=db.prepare("SELECT owner_id,session_id,active_lease,cursor_seq FROM ak_host_v1_sessions
                    WHERE active_lease IS NOT NULL AND touched+COALESCE(lease_ms,0)<=?1
                    AND (lease_ms IS NOT NULL OR touched+60000<=?1) AND (?2 IS NULL OR owner_id=?2) ORDER BY owner_id,session_id LIMIT 64")?;
                let rows=stmt.query_map(params![now(db)?,owner],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,
                    r.get::<_,String>(2)?,r.get::<_,u64>(3)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                drop(stmt);
                let mut batch=Vec::new();
                for (owner,session,encoded,mut cursor) in rows {
                    let lease:Lease=serde_json::from_str(&encoded)?;
                    ensure!(lease.owner_id==owner && lease.session_id==session && lease.encoded()?==encoded,"INVALID_LEASE");
                    close(db,&lease,&mut cursor,"interrupted",false,None)?;
                    batch.push(lease);
                }
                Ok(batch)
            }).await?;
            let done = batch.len() < 64;
            recovered.extend(batch);
            if done {
                return Ok(recovered);
            }
        }
    }
}

pub(super) fn touch(db: &Connection, lease: &Lease, cursor: Option<u64>) -> Result<()> {
    let changed = db.execute(
        "UPDATE ak_host_v1_sessions SET cursor_seq=COALESCE(?1,cursor_seq),touched=?2
        WHERE owner_id=?3 AND session_id=?4 AND active_lease=?5 AND touched+lease_ms>?2",
        params![
            cursor,
            now(db)?,
            lease.owner_id,
            lease.session_id,
            lease.encoded()?
        ],
    )?;
    ensure!(changed == 1, "STALE_LEASE");
    Ok(())
}

pub(super) fn close(
    db: &Connection,
    lease: &Lease,
    cursor: &mut u64,
    outcome: &str,
    confirmed: bool,
    bound: Option<&str>,
) -> Result<Value> {
    let key = lease.key()?;
    db.execute(
        "UPDATE ak_host_v1_tools SET status='unknown' WHERE lease_key=? AND status='pending'",
        [&key],
    )?;
    db.execute(
        "UPDATE ak_rust_v1_offers SET active=0 WHERE lease_key=? AND active=1",
        [&key],
    )?;
    let unknown:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM ak_host_v1_tools
        WHERE lease_key=?1 AND status='unknown') OR EXISTS(SELECT 1 FROM ak_rust_v1_observed WHERE lease_key=?1)",
        [&key],|r|r.get(0))?;
    let status = if unknown && outcome == "succeeded" {
        "interrupted"
    } else {
        outcome
    };
    let changed = db.execute(
        "UPDATE ak_host_v1_runs SET status=?
        WHERE lease_key=? AND run_id=? AND status='running'",
        params![status, key, lease.run_id],
    )?;
    if changed != 1 {
        bail!("STALE_LEASE")
    }
    let mut data = json!({"status":status});
    if unknown {
        data["code"] = "EFFECT_UNKNOWN".into()
    }
    let event = append(
        db,
        lease,
        cursor,
        json!({"type":"run.status","runId":lease.run_id,"data":data}),
    )?;
    continuation::settle(db, lease, *cursor, confirmed, unknown, status, bound)?;
    let changed=db.execute("UPDATE ak_host_v1_sessions SET active_lease=NULL,lease_ms=NULL,cursor_seq=?,touched=?,native_id=NULL
        WHERE owner_id=? AND session_id=? AND active_lease=?",
        params![*cursor,now(db)?,lease.owner_id,lease.session_id,lease.encoded()?])?;
    ensure!(changed == 1, "STALE_LEASE");
    crate::delegation::retire_parent(db, &key)?;
    Ok(event)
}

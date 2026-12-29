//! Shared by local service adapters. Resolve the authenticated owner's
//! public root runs only; never construct Run from untrusted cursor/IDs.
use crate::{AgentApp, runtime::Run, store::id};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};

fn has_children(db: &Connection) -> Result<bool> {
    Ok(db.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_schema WHERE type='table' AND name='ak_rust_v1_children')",[],|r|r.get(0))?)
}

impl AgentApp {
    pub async fn check_session(&self, session: &str) -> Result<()> {
        id(session, false)?;
        ensure!(!session.contains(char::is_control), "INVALID_INPUT");
        let session = session.to_owned();
        self.store
            .read(move |db| {
                if has_children(db)? {
                    let child: bool = db.query_row(
                        "SELECT EXISTS(SELECT 1 FROM ak_rust_v1_children WHERE child_id=?)",
                        [session],
                        |r| r.get(0),
                    )?;
                    ensure!(!child, "NOT_FOUND");
                }
                Ok(())
            })
            .await
    }

    pub async fn lookup_run(&self, run_id: &str) -> Result<(Run, String)> {
        self.app.check(None)?;
        id(run_id, false)?;
        let owner = self.owner.clone();
        let run = run_id.to_owned();
        self.store.read(move |db|{
            if has_children(db)? {
                let child:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM ak_rust_v1_children WHERE run_id=?)",[&run],|r|r.get(0))?;
                ensure!(!child,"NOT_FOUND");
            }
            let (session_id,status,cursor):(String,String,u64)=db.query_row(
                "SELECT r.session_id,r.status,t.start_cursor FROM ak_host_v1_runs r
                 JOIN ak_rust_v1_turn t ON t.lease_key=r.lease_key WHERE r.owner_id=? AND r.run_id=?",
                 params![owner,run],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.context("NOT_FOUND")?;
            Ok((Run{session_id,run_id:run,cursor,created:false},status))
        }).await
    }

    /// Accept only the start marker or an event delivered for this run.
    /// Return true when a subscriber already has its terminal receipt.
    pub(crate) async fn validate_cursor(&self, run: &Run, after: u64) -> Result<bool> {
        if after == run.cursor {
            return Ok(false);
        }
        ensure!(
            after > run.cursor && after <= agent_kernel::policy::contracts::MAX_SAFE_MS,
            "BAD_CURSOR"
        );
        let owner = self.owner.clone();
        let run = run.clone();
        self.store.read(move|db|{
            let terminal:bool=db.query_row("SELECT json_extract(payload,'$.type')='run.status'
                FROM ak_host_v1_events WHERE owner_id=? AND session_id=? AND seq=? AND json_extract(payload,'$.runId')=?",
                params![owner,run.session_id,after,run.run_id],|r|r.get(0)).optional()?.context("BAD_CURSOR")?;
            Ok(terminal)
        }).await
    }
}

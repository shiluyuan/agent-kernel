use super::{ChildStatus, Handle, Shared, Summary};
use crate::{
    store::{active, now},
    turn::Lease,
};
use anyhow::{Context, Result, ensure};
use rusqlite::{Connection, OptionalExtension, params};
use std::sync::Arc;

fn opened(db: &Connection, key: &str) -> Result<()> {
    let open: bool = db.query_row(
        "SELECT EXISTS(SELECT 1 FROM ak_rust_v1_parents WHERE parent_key=? AND closed=0)",
        [key],
        |r| r.get(0),
    )?;
    ensure!(open, "PARENT_CLOSED");
    Ok(())
}

impl Shared {
    pub(super) async fn initialize(self: &Arc<Self>) -> Result<()> {
        let s = self.clone();
        self.store.write(false,move|db,writer|{
            active(db,writer,&s.parent)?;
            db.execute_batch(include_str!("registry.sql"))?;
            let child:bool=db.query_row("SELECT EXISTS(SELECT 1 FROM ak_rust_v1_children WHERE run_id=?)",[&s.parent.run_id],|r|r.get(0))?;
            ensure!(!child,"DEPTH_EXCEEDED");
            db.execute("INSERT INTO ak_rust_v1_parents(parent_key,owner_id,run_id,revision) VALUES(?,?,?,?) ON CONFLICT DO NOTHING",
                params![s.key,s.parent.owner_id,s.parent.run_id,s.app.revision()])?;
            let prior:String=db.query_row("SELECT revision FROM ak_rust_v1_parents WHERE parent_key=? AND owner_id=? AND run_id=?",
                params![s.key,s.parent.owner_id,s.parent.run_id],|r|r.get(0)).optional()?.context("REQUEST_CONFLICT")?;
            ensure!(prior==s.app.revision(),"PROFILE_REVISION_CHANGED");
            opened(db,&s.key)
        }).await
    }

    /// Atomically reserve count, execution capacity and token budget. A lost
    /// ACK returns the existing handle even after a child has completed.
    pub(super) async fn reserve(
        self: &Arc<Self>,
        request: String,
        role: String,
        intent: String,
        tokens: u64,
        lease: Lease,
    ) -> Result<(Handle, bool)> {
        let s = self.clone();
        self.store.write(false,move|db,writer|{
            active(db,writer,&s.parent)?;
            opened(db,&s.key)?;
            if let Some((handle,previous))=db.query_row("SELECT child_id,run_id,intent FROM ak_rust_v1_children WHERE parent_key=? AND request_id=?",
                params![s.key,request],|r|Ok((Handle{child_id:r.get(0)?,run_id:r.get(1)?},r.get::<_,String>(2)?))).optional()? {
                ensure!(previous==intent,"REQUEST_CONFLICT");
                return Ok((handle,false));
            }
            let (count,running,charged):(u32,usize,u64)=db.query_row(
                "SELECT count(*),coalesce(sum(state IN ('pending','running','cancelling','unconfirmed')),0),
                 coalesce(sum(coalesce(charged,reservation)),0) FROM ak_rust_v1_children WHERE parent_key=?",
                [&s.key],|r|Ok((r.get(0)?,r.get(1)?,r.get(2)?)))?;
            ensure!(count<s.limits.max_children,"CHILD_LIMIT");
            ensure!(running<s.slots,"INSUFFICIENT_CAPACITY");
            ensure!(tokens>0 && tokens<=s.limits.token_budget.saturating_sub(charged),"BUDGET_EXCEEDED");
            let handle=Handle{child_id:lease.session_id,run_id:lease.run_id};
            db.execute("INSERT INTO ak_rust_v1_children(child_id,parent_key,request_id,intent,role,run_id,reservation,state,expires_ms)
                        VALUES(?,?,?,?,?,?,?,'pending',?)",
                params![handle.child_id,s.key,request,intent,role,handle.run_id,tokens,now(db)?+s.limits.timeout_ms as i64])?;
            Ok((handle,true))
        }).await
    }

    pub(super) async fn start(self: &Arc<Self>, handle: Handle) -> Result<bool> {
        let s = self.clone();
        self.store
            .write(false, move |db, writer| {
                active(db, writer, &s.parent)?;
                opened(db, &s.key)?;
                Ok(db.execute(
                    "UPDATE ak_rust_v1_children SET state='running'
                WHERE parent_key=? AND child_id=? AND state='pending' AND expires_ms>?",
                    params![s.key, handle.child_id, now(db)?],
                )? == 1)
            })
            .await
    }

    pub(super) async fn can_continue(self: &Arc<Self>, handle: Handle) -> Result<bool> {
        let s = self.clone();
        self.store
            .write(true, move |db, writer| {
                active(db, writer, &s.parent)?;
                opened(db, &s.key)?;
                Ok(db.query_row(
                    "SELECT state='running' AND expires_ms>? FROM ak_rust_v1_children
                WHERE parent_key=? AND child_id=?",
                    params![now(db)?, s.key, handle.child_id],
                    |r| r.get(0),
                )?)
            })
            .await
    }

    pub(super) async fn complete(
        self: &Arc<Self>,
        handle: Handle,
        state: &'static str,
        summary: Option<Summary>,
    ) -> Result<()> {
        let s = self.clone();
        self.store.write(true,move|db,writer|{
            // Consume the reservation on ambiguous exits. Credit actual usage
            // only after the authorized parent has received a clean receipt.
            let parent_live=active(db,writer,&s.parent).is_ok() && opened(db,&s.key).is_ok();
            let (prior,unexpired):(String,bool)=db.query_row("SELECT state,expires_ms>? FROM ak_rust_v1_children
                WHERE parent_key=? AND child_id=?",params![now(db)?,s.key,handle.child_id],|r|Ok((r.get(0)?,r.get(1)?)))?;
            if !matches!(prior.as_str(),"pending"|"running"|"cancelling") {return Ok(());}
            let state=if state!="unconfirmed" && (!parent_live || !unexpired || prior=="cancelling") {"cancelled"} else {state};
            let summary=summary.filter(|_|state=="succeeded");
            let data=summary.as_ref().map(serde_json::to_string).transpose()?;
            db.execute("UPDATE ak_rust_v1_children SET state=?,summary=?,charged=coalesce(?,reservation)
                 WHERE parent_key=? AND child_id=?",
                 params![state,data,summary.map(|s|s.tokens),s.key,handle.child_id])?;
            Ok(())
        }).await
    }

    pub(super) async fn statuses(
        self: &Arc<Self>,
        handles: Vec<Handle>,
    ) -> Result<Vec<ChildStatus>> {
        let s = self.clone();
        self.store.write(true,move|db,writer|{
            active(db,writer,&s.parent)?;
            let mut stmt=db.prepare("SELECT role,state,summary FROM ak_rust_v1_children WHERE parent_key=? AND child_id=? AND run_id=?")?;
            let mut result=Vec::new();
            for h in handles {
                let (role,status,summary):(String,String,Option<String>)=stmt.query_row(params![s.key,h.child_id,h.run_id],
                    |r|Ok((r.get(0)?,r.get(1)?,r.get(2)?))).optional()?.context("NOT_FOUND")?;
                result.push(ChildStatus{handle:h,role,status,summary:summary.as_deref().map(serde_json::from_str).transpose()?});
            }
            Ok(result)
        }).await
    }

    pub(super) async fn request_cancel(self: &Arc<Self>, handle: Option<Handle>) -> Result<bool> {
        let s = self.clone();
        self.store.write(true,move|db,writer|{
            if let Some(h)=handle {
                active(db,writer,&s.parent)?;
                let state:String=db.query_row("SELECT state FROM ak_rust_v1_children WHERE parent_key=? AND child_id=? AND run_id=?",
                    params![s.key,h.child_id,h.run_id],|r|r.get(0)).optional()?.context("NOT_FOUND")?;
                if !matches!(state.as_str(),"pending"|"running"|"cancelling") {return Ok(false);}
                db.execute("UPDATE ak_rust_v1_children SET state='cancelling' WHERE parent_key=? AND child_id=?",
                    params![s.key,h.child_id])?;
            } else {
                // The authorized owner can always clean up after its parent
                // closed. The key is bound to that exact attempt and epoch.
                db.execute("UPDATE ak_rust_v1_parents SET closed=1 WHERE parent_key=?",[&s.key])?;
                db.execute("UPDATE ak_rust_v1_children SET state='cancelling' WHERE parent_key=? AND state IN ('pending','running')",[&s.key])?;
            }
            Ok(true)
        }).await
    }
}

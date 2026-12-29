//! Scoped native continuation. The trusted caller fingerprints the complete
//! engine, account, workspace, authorization and configuration revision. The
//! unscoped legacy native_id is never returned as a continuation.
use crate::turn::Lease;
use agent_kernel::policy::session::{self, Completion, Guard, Reservation, Settlement};
use anyhow::{Result, bail, ensure};
use rusqlite::{Connection, OptionalExtension, params};

struct Prior {
    route: String,
    native: Option<String>,
    token: Option<String>,
    cursor: u64,
}

fn prior(db: &Connection, lease: &Lease) -> Result<Option<Prior>> {
    Ok(db
        .query_row(
            "SELECT binding_hash,native_id,lease_key,through_seq FROM ak_host_v1_native_resume
        WHERE owner_id=? AND session_id=?",
            [&lease.owner_id, &lease.session_id],
            |r| {
                Ok(Prior {
                    route: r.get(0)?,
                    native: r.get(1)?,
                    token: r.get(2)?,
                    cursor: r.get(3)?,
                })
            },
        )
        .optional()?)
}

pub(crate) fn reserve(
    db: &Connection,
    lease: &Lease,
    route: Option<&str>,
    cursor: u64,
    legacy: bool,
) -> Result<Option<String>> {
    let last = prior(db, lease)?;
    let Some(route) = route else {
        // A portable turn is never allowed to silently clear a crashed guard.
        ensure!(
            !legacy && last.as_ref().is_none_or(|p| p.token.is_none()),
            "CONFLICT"
        );
        db.execute(
            "DELETE FROM ak_host_v1_native_resume WHERE owner_id=? AND session_id=?",
            [&lease.owner_id, &lease.session_id],
        )?;
        return Ok(None);
    };
    ensure!(
        route.len() == 64
            && route
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)),
        "INVALID_ROUTE"
    );
    let guard = last.as_ref().map(|p| Guard {
        same_identity: p.route == route,
        same_generation: p.cursor == cursor,
        outstanding_lease: p.token.is_some(),
    });
    let previous = match session::reserve(false, legacy, guard) {
        Reservation::Conflict => bail!("CONFLICT"),
        Reservation::Fresh => None,
        Reservation::Resume => last.and_then(|p| p.native),
    };
    db.execute(
        "INSERT INTO ak_host_v1_native_resume
        (owner_id,session_id,binding_hash,native_id,lease_key,through_seq) VALUES(?,?,?,?,?,?)
        ON CONFLICT(owner_id,session_id) DO UPDATE SET lease_key=excluded.lease_key",
        params![
            lease.owner_id,
            lease.session_id,
            route,
            previous,
            lease.key()?,
            cursor
        ],
    )?;
    Ok(previous)
}

pub(crate) fn check_bound(db: &Connection, lease: &Lease, bound: &str) -> Result<()> {
    if let Some(last) = prior(db, lease)? {
        ensure!(
            last.token == Some(lease.key()?) && last.native.as_deref().is_none_or(|id| id == bound),
            "CONFLICT"
        );
    }
    Ok(())
}

pub(crate) fn settle(
    db: &Connection,
    lease: &Lease,
    cursor: u64,
    confirmed: bool,
    unknown: bool,
    status: &str,
    bound: Option<&str>,
) -> Result<()> {
    let Some(last) = prior(db, lease)? else {
        return Ok(());
    };
    let action = Completion {
        owns_lease: last.token == Some(lease.key()?),
        confirmed,
        unknown_effect: unknown,
        succeeded: status == "succeeded",
        has_prior: last.native.is_some(),
        has_candidate: bound.is_some(),
        same_native_id: last.native.as_deref() == bound,
    }
    .settle();
    match action {
        Settlement::Hold => (),
        Settlement::Clear => {
            db.execute(
                "DELETE FROM ak_host_v1_native_resume WHERE owner_id=? AND session_id=?",
                [&lease.owner_id, &lease.session_id],
            )?;
        }
        Settlement::KeepPrior | Settlement::BindCandidate => {
            let native = if action == Settlement::KeepPrior {
                last.native.as_deref()
            } else {
                bound
            };
            db.execute(
                "UPDATE ak_host_v1_native_resume SET native_id=?,through_seq=?,lease_key=NULL
                WHERE owner_id=? AND session_id=?",
                params![native, cursor, lease.owner_id, lease.session_id],
            )?;
        }
    }
    Ok(())
}

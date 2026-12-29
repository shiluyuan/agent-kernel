use agent_kernel_host::{
    receipts::{Effect, VerifiedEffect},
    store::{SqliteStore, digest},
    turn::Lease,
};
use anyhow::Result;
use rusqlite::Connection;
use serde_json::{Value, json};

fn fact(l: &Lease, n: u64, kind: &str, data: Value) -> Value {
    json!({"eventVersion":1,"executionId":l.execution_id,"epoch":l.epoch,
       "runId":l.run_id,"sessionId":l.session_id,"scope":"run","runtimeSequence":n.to_string(),
       "type":kind,"data":data})
}

#[tokio::test]
async fn competing_claims_and_atomic_commit_after_sqlite_fault() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("claims.db");
    let a = SqliteStore::open(&path).await?;
    let b = SqliteStore::open(&path).await?;
    let l = Lease::new("o", "s", "r");
    let other = Lease::new("o", "s", "r2");
    let input = json!("intent");
    let (one, two) = tokio::join!(a.begin(&l, "req", &input), b.begin(&other, "req", &input));
    let (one, two) = (one?, two?);
    assert_ne!(one.created, two.created);
    assert_eq!(one.lease, two.lease);
    let (winner, loser) = if one.created { (a, b) } else { (b, a) };
    let l = one.lease;
    assert!(loser.heartbeat(&l).await.is_err());
    assert!(
        loser
            .begin(&other, "req", &json!("different"))
            .await
            .is_err()
    );
    assert!(loser.begin(&other, "req2", &input).await.is_err());
    let accepted = fact(&l, 1, "run.input_accepted", json!({}));
    let second = fact(
        &l,
        2,
        "message.delta",
        json!({"messageId":"msg","role":"assistant","text":"a"}),
    );
    let third = fact(
        &l,
        3,
        "message.completed",
        json!({"messageId":"msg","role":"assistant","text":"answer"}),
    );
    let end = fact(
        &l,
        4,
        "run.closed",
        json!({"outcome":"succeeded","cleanup":"confirmed"}),
    );
    let invalid = fact(&l, 1, "run.closed", end["data"].clone());
    assert!(winner.commit(&l, &invalid).await.is_err());
    assert_eq!(winner.commit(&l, &accepted).await?.through, 1);
    let db = Connection::open(&path)?;
    db.execute_batch("CREATE TRIGGER inject BEFORE INSERT ON ak_host_v1_events BEGIN SELECT RAISE(ABORT,'fault'); END")?;
    assert!(winner.commit(&l, &second).await.is_err());
    assert_eq!(
        db.query_row("SELECT through_seq FROM ak_host_v1_runs", [], |r| r
            .get::<_, String>(0))?,
        "1"
    );
    assert_eq!(winner.history("o", "s", 0, 100).await?.latest, 0);
    db.execute_batch("DROP TRIGGER inject")?;
    assert_eq!(winner.commit(&l, &second).await?.through, 2);
    assert!(!winner.commit(&l, &second).await?.inserted);
    let mut conflict = second.clone();
    conflict["data"]["text"] = "different".into();
    assert_eq!(
        winner.commit(&l, &conflict).await.unwrap_err().to_string(),
        "CONFLICT"
    );
    assert_eq!(
        winner.commit(&l, &end).await.unwrap_err().to_string(),
        "GAP"
    );
    assert_eq!(winner.commit(&l, &second).await?.through, 2);
    assert_eq!(winner.commit(&l, &third).await?.through, 3);
    db.execute_batch(
        "CREATE TRIGGER crash BEFORE UPDATE OF active_lease ON ak_host_v1_sessions
        WHEN NEW.active_lease IS NULL BEGIN SELECT RAISE(ABORT,'fault'); END",
    )?;
    assert!(winner.commit(&l, &end).await.is_err());
    assert!(winner.history("o", "s", 0, 10).await?.active.is_some());
    assert_eq!(winner.commit(&l, &third).await?.through, 3);
    db.execute_batch("DROP TRIGGER crash")?;
    assert_eq!(winner.commit(&l, &end).await?.through, 4);
    assert!(!winner.commit(&l, &end).await?.inserted);
    assert_eq!(
        winner.history("o", "s", 1, 1).await?.events[0]["sequence"],
        2
    );
    assert_eq!(winner.history("o", "s", 0, 10).await?.latest, 3);
    assert!(winner.history("o", "s", 4, 10).await.is_err());
    assert!(
        winner
            .history("another", "s", 0, 10)
            .await?
            .events
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
async fn authority_is_rechecked_before_decision_and_not_granted_by_accepted() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    let l = Lease::new("o", "s", "r");
    db.begin(&l, "req", &json!("approve")).await?;
    let offer = json!({"requestId":"q","title":"Permission","options":[
        {"id":"yes","effect":"allow","label":"Yes","scope":"once"},
        {"id":"no","effect":"deny","label":"No","scope":"once"}]});
    let first = fact(&l, 1, "approval.requested", offer.clone());
    let mut bad = first.clone();
    bad["runId"] = "other".into();
    assert!(db.commit(&l, &bad).await.is_err());
    db.commit(&l, &first).await?;
    assert!(
        db.commit(&l, &fact(&l, 2, "approval.requested", offer))
            .await
            .is_err()
    );
    let yes = json!("yes");
    let other = Lease {
        owner_id: "b".into(),
        ..l.clone()
    };
    assert!(
        db.claim_decision(&other, "q", "click", &yes, true)
            .await
            .is_err()
    );
    assert!(
        db.claim_decision(&l, "q", "click", &json!("root"), true)
            .await
            .is_err()
    );
    assert!(
        db.claim_decision(&l, "q", "click", &yes, false)
            .await
            .is_err()
    );
    let (a, b) = tokio::join!(
        db.claim_decision(&l, "q", "click", &yes, true),
        db.claim_decision(&l, "q", "click", &yes, true)
    );
    assert_ne!(a?, b?);
    assert!(
        db.claim_decision(&l, "q", "click", &yes, false)
            .await
            .is_err()
    );
    assert!(db.claim_decision(&l, "q", "new", &yes, true).await.is_err());
    assert!(
        db.claim_decision(&l, "q", "click", &json!("no"), true)
            .await
            .is_err()
    );
    let contradiction = fact(
        &l,
        2,
        "approval.resolved",
        json!({"requestId":"q","optionId":"no"}),
    );
    assert_eq!(
        db.commit(&l, &contradiction).await.unwrap_err().to_string(),
        "CONFLICT"
    );
    assert_eq!(db.history("o", "s", 0, 10).await?.events.len(), 1);
    db.commit(
        &l,
        &fact(
            &l,
            2,
            "approval.expired",
            json!({"requestId":"q","reason":"timeout"}),
        ),
    )
    .await?;
    assert!(
        db.claim_decision(&l, "q", "late", &yes, true)
            .await
            .is_err()
    );
    assert!(
        db.commit(
            &l,
            &fact(
                &l,
                3,
                "approval.resolved",
                json!({"requestId":"q","optionId":"yes"})
            )
        )
        .await
        .is_err()
    );
    db.commit(&l,&fact(&l,3,"interaction.requested",json!({"requestId":"query","title":"Q",
        "questions":[{"id":"color","kind":"multiple","prompt":"Colors","required":true,"options":[{"id":"r","label":"red"}]}]}))).await?;
    for invalid in [
        json!({}),
        json!({"color":["blue"]}),
        json!({"color":["r","r"]}),
        json!({"color":["r"],"more":1}),
    ] {
        assert!(
            db.claim_decision(&l, "query", "choice", &invalid, true)
                .await
                .is_err()
        );
    }
    assert!(
        db.claim_decision(&l, "query", "choice", &json!({"color":["r"]}), true)
            .await?
    );
    db.finish(&l, "cancelled").await?;
    assert!(
        db.claim_decision(&l, "query", "choice", &json!({"color":["r"]}), true)
            .await
            .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn lost_business_reply_new_writer_only_reads_the_original_ticket() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("host.db");
    let a = SqliteStore::open(&path).await?;
    let l = Lease::new("tenant", "s", "r");
    let peer = Lease::new("tenant", "peer", "run");
    let effect = Effect {
        boundary: "support".into(),
        effect_id: "authorized-action-1".into(),
        target: "project".into(),
        authorization: "rep-1@rev7".into(),
    };
    let input = json!({"summary":"lost reply"});
    a.begin_with(&l, "req", &input, 5000, None).await?;
    a.begin_with(&peer, "req", &input, 60_000, None).await?;
    assert!(
        a.claim_effect(&l, "op", "ticket", &input, &effect, false)
            .await
            .is_err()
    );
    assert!(a.tool_receipt(&l, "op").await?.is_none());
    let (a1, a2) = tokio::join!(
        a.claim_effect(&l, "op", "ticket", &input, &effect, true),
        a.claim_effect(&l, "op", "ticket", &input, &effect, true)
    );
    assert_ne!(a1?.claimed, a2?.claimed);
    assert!(a.claim_tool(&l, "op", "ticket", &input).await.is_err());
    // Independent downstream transaction commits before the Host can settle.
    let business = dir.path().join("business.db");
    Connection::open(&business)?.execute_batch("CREATE TABLE tickets(owner TEXT,boundary TEXT,effect_id TEXT,ticket INTEGER,
        UNIQUE(owner,boundary,effect_id)); INSERT INTO tickets VALUES('tenant','support','authorized-action-1',315)")?;
    let b = SqliteStore::open(&path).await?;
    Connection::open(&path)?.execute("UPDATE ak_host_v1_sessions SET touched=touched-10000", [])?;
    assert!(a.heartbeat(&l).await.is_err());
    assert_eq!(b.recover().await?, vec![l.clone()]);
    a.heartbeat(&peer).await?;
    let next = Lease::new("tenant", "s", "r2");
    b.begin(&next, "next", &input).await?;
    assert!(a.settle_tool(&l, "op", "succeeded", None).await.is_err());
    assert_eq!(b.tool_receipt(&l, "op").await?.unwrap().status, "unknown");
    let history = b.history("tenant", "s", 0, 10).await?;
    assert_eq!(history.events[0]["type"], "run.status");
    assert_eq!(history.events[0]["data"]["status"], "interrupted");
    assert!(
        b.claim_effect(&next, "retry", "ticket", &json!({}), &effect, true)
            .await
            .is_err()
    );
    let revoked = Effect {
        authorization: "another actor".into(),
        ..effect.clone()
    };
    assert!(
        b.claim_effect(&next, "retry", "ticket", &input, &revoked, true)
            .await
            .is_err()
    );
    let frozen = b
        .claim_effect(&next, "retry", "ticket", &input, &effect, true)
        .await?;
    assert!(!frozen.claimed);
    assert_eq!(frozen.status, "unknown");
    assert!(
        b.settle_tool(&next, "retry", "succeeded", Some(&json!(999)))
            .await
            .is_err()
    );
    assert_eq!(
        b.reconcile_effect(&next, "retry", &effect, true, |_| async { Ok(None) })
            .await?
            .status,
        "unknown"
    );
    assert!(
        b.reconcile_effect(&next, "retry", &effect, true, |mut query| async move {
            query.effect_id = "wrong".into();
            Ok(Some(VerifiedEffect {
                query,
                status: "succeeded".into(),
                result: json!(9),
            }))
        })
        .await
        .is_err()
    );
    let checked = b
        .reconcile_effect(&next, "retry", &effect, true, |query| async {
            let db = Connection::open(&business)?;
            let ticket: i64 = db.query_row(
                "SELECT ticket FROM tickets WHERE owner=? AND boundary=? AND effect_id=?",
                [&query.owner_id, &query.boundary, &query.effect_id],
                |r| r.get(0),
            )?;
            Ok(Some(VerifiedEffect {
                query,
                status: "succeeded".into(),
                result: json!({"id":ticket}),
            }))
        })
        .await?;
    assert_eq!(checked.result, Some(json!({"id":315})));
    assert_eq!(
        b.tool_receipt(&l, "op").await?.unwrap().result,
        checked.result
    );
    let replay = b
        .claim_effect(&next, "again", "ticket", &input, &effect, true)
        .await?;
    assert!(!replay.claimed);
    assert_eq!(replay.result, checked.result);
    assert_eq!(
        Connection::open(&business)?
            .query_row("SELECT COUNT(*) FROM tickets", [], |r| r.get::<_, i64>(0))?,
        1
    );
    Ok(())
}

#[tokio::test]
async fn scoped_native_continuation_requires_matched_identity_and_confirmed_cleanup() -> Result<()>
{
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("store.db");
    let route = digest(&json!(["account", "workspace", "codex", "policy@1"]))?;
    let l = Lease::new("owner", "s", "r");
    let a = SqliteStore::open(&path).await?;
    a.begin_with(&l, "first", &json!("first"), 60_000, Some(&route))
        .await?;
    a.commit(
        &l,
        &fact(
            &l,
            1,
            "runtime.session_bound",
            json!({"nativeSessionId":"guarded"}),
        ),
    )
    .await?;
    a.commit(&l, &fact(&l, 2, "run.input_accepted", json!({})))
        .await?;
    a.commit(
        &l,
        &fact(
            &l,
            3,
            "run.closed",
            json!({"outcome":"succeeded","cleanup":"confirmed"}),
        ),
    )
    .await?;
    drop(a);
    let b = SqliteStore::open(&path).await?;
    let next = Lease::new("owner", "s", "r2");
    assert!(
        b.begin_with(
            &next,
            "second",
            &json!("next"),
            60_000,
            Some(&digest(&json!("other"))?)
        )
        .await
        .is_err()
    );
    let claim = b
        .begin_with(&next, "second", &json!("next"), 60_000, Some(&route))
        .await?;
    assert_eq!(claim.native_session_id.as_deref(), Some("guarded"));
    assert!(
        b.commit(
            &next,
            &fact(
                &next,
                1,
                "runtime.session_bound",
                json!({"nativeSessionId":"changed"})
            )
        )
        .await
        .is_err()
    );
    b.commit(&next, &fact(&next, 1, "run.input_accepted", json!({})))
        .await?;
    b.claim_tool(&next, "op", "unknown", &json!({})).await?;
    let state = b
        .commit(
            &next,
            &fact(
                &next,
                2,
                "run.closed",
                json!({"outcome":"succeeded","cleanup":"confirmed"}),
            ),
        )
        .await?;
    assert_eq!(state.status, "interrupted");
    assert_eq!(
        b.tool_receipt(&next, "op").await?.unwrap().status,
        "unknown"
    );
    assert!(
        b.begin_with(
            &Lease::new("owner", "s", "r3"),
            "third",
            &json!("third"),
            60_000,
            Some(&route)
        )
        .await
        .is_err()
    );
    Ok(())
}

#[tokio::test]
async fn only_proven_unsent_rejections_release_the_route_guard() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    let route = digest(&json!(["account", "workspace", "codex", "policy@1"]))?;
    let input = json!("request");
    let one = Lease::new("o", "s", "r1");
    db.begin_with(&one, "a", &input, 60_000, Some(&route))
        .await?;
    db.reject_before_dispatch(&one, "failed").await?;
    let two = Lease::new("o", "s", "r2");
    db.begin_with(&two, "b", &input, 60_000, Some(&route))
        .await?;
    db.commit(&two, &fact(&two, 1, "run.input_accepted", json!({})))
        .await?;
    assert!(db.reject_before_dispatch(&two, "failed").await.is_err());
    db.finish(&two, "interrupted").await?;
    assert!(
        db.begin_with(
            &Lease::new("o", "s", "r3"),
            "c",
            &input,
            60_000,
            Some(&route)
        )
        .await
        .is_err()
    );
    let other = Lease::new("o", "other", "one");
    db.begin(&other, "a", &input).await?;
    db.claim_tool(&other, "claim", "query", &json!({})).await?;
    assert!(db.reject_before_dispatch(&other, "failed").await.is_err());
    Ok(())
}

#[tokio::test]
async fn session_scope_missing_revision_and_diagnostics_are_not_guessed() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    let l = Lease::new("o", "s", "r");
    db.begin(&l, "request", &json!("intent")).await?;
    let mut session = fact(
        &l,
        1,
        "message.completed",
        json!({"role":"assistant","text":"room","messageId":"m"}),
    );
    session["scope"] = "session".into();
    assert!(db.commit(&l, &session).await.is_err());
    session["runId"] = Value::Null;
    for invalid in ["0", "01", "18446744073709551616"] {
        session["runtimeSequence"] = invalid.into();
        assert!(db.commit(&l, &session).await.is_err());
    }
    session["runtimeSequence"] = "1".into();
    assert!(db.commit(&l, &session).await?.events[0]["runId"].is_null());
    let delta =
        json!({"activityId":"plan","revision":2,"baseRevision":1,"changes":{"title":"new"}});
    let missing = db
        .commit(&l, &fact(&l, 2, "activity.delta", delta.clone()))
        .await?;
    assert_eq!(
        missing.events[0]["data"]["code"],
        "activity.snapshot_required"
    );
    let snapshot = json!({"activityId":"plan","revision":3,"kind":"step","title":"current","status":"running"});
    db.commit(&l, &fact(&l, 3, "activity.snapshot", snapshot))
        .await?;
    assert!(
        db.commit(&l, &fact(&l, 4, "activity.delta", delta))
            .await?
            .events
            .is_empty()
    );
    let mut status = fact(
        &l,
        5,
        "diagnostic",
        json!({"code":"answer.incomplete.turns","message":"private","severity":"warning"}),
    );
    status["scope"] = "session".into();
    status["runId"] = Value::Null;
    assert!(
        !db.commit(&l, &status).await?.events[0]
            .to_string()
            .contains("private")
    );
    db.commit(&l, &fact(&l, 6, "run.input_accepted", json!({})))
        .await?;
    db.commit(
        &l,
        &fact(&l, 7, "run.native_ended", json!({"outcome":"failed"})),
    )
    .await?;
    let mut end = fact(
        &l,
        8,
        "run.closed",
        json!({"outcome":"succeeded","cleanup":"confirmed"}),
    );
    assert!(db.commit(&l, &end).await.is_err());
    end["data"]["outcome"] = "failed".into();
    assert_eq!(db.commit(&l, &end).await?.status, "failed");
    Ok(())
}

#[tokio::test]
async fn unknown_is_frozen_and_late_lookup_cannot_outlive_its_lease() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    let l = Lease::new("o", "s", "r");
    db.begin(&l, "a", &json!("intent")).await?;
    let e = Effect {
        boundary: "b".into(),
        effect_id: "1".into(),
        target: "project".into(),
        authorization: "1".into(),
    };
    db.claim_effect(&l, "op", "write", &json!({}), &e, true)
        .await?;
    db.settle_tool(&l, "op", "unknown", None).await?;
    assert!(
        db.settle_tool(&l, "op", "succeeded", Some(&json!(1)))
            .await
            .is_err()
    );
    let late = db
        .reconcile_effect(&l, "op", &e, true, |query| async {
            db.finish(&l, "cancelled").await?;
            Ok(Some(VerifiedEffect {
                query,
                status: "succeeded".into(),
                result: json!(1),
            }))
        })
        .await;
    assert_eq!(late.unwrap_err().to_string(), "STALE_LEASE");
    assert_eq!(db.tool_receipt(&l, "op").await?.unwrap().status, "unknown");
    Ok(())
}

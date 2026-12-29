//! Scripted Host-level jobs verify accounting and isolation only. They do
//! not assert that any model autonomously selected a tool or role.
use agent_kernel_host::{
    app::{AppBuilder, ResolvedApp, ToolSpec},
    capability::{Proof, Route},
    definition::AgentDefinition,
    delegation::{ChildContext, Delegation, Summary},
    profile::Profile,
    store::SqliteStore,
    turn::Lease,
};
use anyhow::Result;
use serde_json::{Value, json};
use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

fn gewu(calls: Arc<AtomicUsize>) -> Result<ResolvedApp> {
    let mut p = Profile::new("analytics-readonly", "codex", "example", "fixture", "1")?;
    p.grant_native(&["stream", "system-prompt", "mcp", "callback-tools"])?;
    p.grant("instructions-skill", Route::InstructionsOnly, Proof::Yes)?;
    p.grant("controlled-delegation", Route::Managed, Proof::Yes)?;
    let mut builder = AppBuilder::new(AgentDefinition::load("../../examples/apps/gewu")?);
    let count = calls.clone();
    builder
        .profile(p)?
        .allow_skill("attribution")?
        .hook("confirm_scope", |_| async {
            Ok(json!({"decision":"allow"}))
        })?
        .tool(ToolSpec::read_only("query_metrics"), move |_| {
            count.fetch_add(1, Ordering::SeqCst);
            async {
                let v: Value = serde_json::from_str(include_str!("fixtures/gewu.json"))?;
                Ok(v["tools"]["query_metrics"].clone())
            }
        })?
        .mcp_tool(
            "metrics-catalog",
            ToolSpec::read_only("lookup_definition"),
            move |_| {
                calls.fetch_add(1, Ordering::SeqCst);
                async {
                    let v: Value = serde_json::from_str(include_str!("fixtures/gewu.json"))?;
                    Ok(v["tools"]["lookup_definition"].clone())
                }
            },
        )?;
    builder.build()
}

async fn unexpected(_: ChildContext) -> Result<Summary> {
    panic!("rejected or duplicate job was dispatched")
}

async fn pending(ctx: ChildContext) -> Result<Summary> {
    ctx.cancelled().await;
    anyhow::bail!("cancelled")
}

async fn launch(
    store: &SqliteStore,
    app: &ResolvedApp,
    id: &str,
    slots: usize,
) -> Result<(Delegation, Lease)> {
    let parent = Lease::new("o", id, id);
    store
        .begin(&parent, "start", &json!("authorized parent"))
        .await?;
    let d = Delegation::new(app.clone(), store.clone(), parent.clone(), slots).await?;
    Ok((d, parent))
}

#[tokio::test]
async fn two_real_callbacks_under_separate_handles_and_lost_ack() -> Result<()> {
    let calls = Arc::new(AtomicUsize::new(0));
    let app = gewu(calls.clone())?;
    let store = SqliteStore::open(":memory:").await?;
    let (d, p) = launch(&store, &app, "root", 2).await?;
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let b = barrier.clone();
    let one = d
        .spawn("1", "analyst", "data", 6000, move |ctx| async move {
            assert_eq!(ctx.role(), "analyst");
            assert_eq!(ctx.input(), "data");
            b.wait().await;
            let data = ctx.invoke("tool", "query_metrics", json!({})).await?;
            let delta = data["current"].as_i64().unwrap() - data["previous"].as_i64().unwrap();
            Ok(Summary {
                text: delta.to_string(),
                evidence: vec![data["ref"].as_str().unwrap().into()],
                tokens: 150,
            })
        })
        .await?;
    assert_eq!(
        d.spawn("1", "analyst", "data", 6000, unexpected).await?,
        one
    );
    assert!(
        d.spawn("1", "analyst", "other", 6000, unexpected)
            .await
            .is_err()
    );
    let pending = d
        .wait(std::slice::from_ref(&one), false, Duration::from_millis(5))
        .await?;
    assert!(pending[0].pending());
    let two = d
        .spawn("2", "reviewer", "scope", 6000, move |ctx| async move {
            barrier.wait().await;
            assert!(
                ctx.invoke("deny", "query_metrics", json!({}))
                    .await
                    .is_err()
            );
            let data = ctx.invoke("tool", "lookup_definition", json!({})).await?;
            Ok(Summary {
                text: data["scope"].as_str().unwrap().into(),
                evidence: vec![data["ref"].as_str().unwrap().into()],
                tokens: 80,
            })
        })
        .await?;
    assert_ne!(one.run_id, two.run_id);
    assert_ne!(one.child_id, two.child_id);
    assert_ne!(one.run_id, p.run_id);
    assert!(
        d.spawn("3", "analyst", "extra", 1, unexpected)
            .await
            .is_err()
    );
    let result = d
        .wait(&[one.clone(), two.clone()], false, Duration::from_secs(3))
        .await?;
    assert!(result.iter().all(|r| r.status == "succeeded"));
    let first = result[0].summary.as_ref().unwrap();
    assert_eq!(first.text, "-15000");
    assert_eq!(first.evidence, ["proof-data"]);
    assert_eq!(
        result[1].summary.as_ref().unwrap().evidence,
        ["proof-definition"]
    );
    let reconnect = Delegation::new(app.clone(), store.clone(), p.clone(), 2).await?;
    assert_eq!(
        reconnect
            .spawn("2", "reviewer", "scope", 6000, unexpected)
            .await?,
        two
    );
    assert_eq!(calls.load(Ordering::SeqCst), 2);
    let (foreign, _) = launch(&store, &app, "foreign", 1).await?;
    assert!(foreign.wait(&[one], false, Duration::ZERO).await.is_err());
    assert!(foreign.cancel(&two).await.is_err());
    d.close().await?;
    reconnect.close().await?;
    foreign.close().await?;
    Ok(())
}

#[tokio::test]
async fn budgets_capacity_nested_roles_and_late_completion() -> Result<()> {
    let app = gewu(Arc::default())?;
    let store = SqliteStore::open(":memory:").await?;
    let (no_slots, _) = launch(&store, &app, "zero", 0).await?;
    assert_eq!(
        no_slots
            .spawn("x", "analyst", "task", 10, unexpected)
            .await
            .unwrap_err()
            .to_string(),
        "INSUFFICIENT_CAPACITY"
    );
    let (d, _) = launch(&store, &app, "depth", 2).await?;
    let s = store.clone();
    let a = app.clone();
    let (signal, started) = tokio::sync::oneshot::channel();
    let h = d
        .spawn(
            "one",
            "analyst",
            "calculate",
            11999,
            move |ctx| async move {
                s.begin(ctx.lease(), "child", &json!("work")).await?;
                let nested = Delegation::new(a, s.clone(), ctx.lease().clone(), 1).await;
                assert_eq!(nested.err().unwrap().to_string(), "DEPTH_EXCEEDED");
                signal.send(()).unwrap();
                ctx.cancelled().await;
                s.finish(ctx.lease(), "cancelled").await?;
                Ok(Summary {
                    text: "late".into(),
                    evidence: vec![],
                    tokens: 10,
                })
            },
        )
        .await?;
    tokio::time::timeout(Duration::from_secs(3), started).await??;
    assert_eq!(
        d.spawn("two", "reviewer", "scope", 2, unexpected)
            .await
            .unwrap_err()
            .to_string(),
        "BUDGET_EXCEEDED"
    );
    assert!(d.cancel(&h).await?);
    let result = d.wait(&[h], true, Duration::from_secs(3)).await?;
    assert_eq!(result[0].status, "cancelled");
    assert!(result[0].summary.is_none());
    d.close().await?;
    Ok(())
}

#[tokio::test]
async fn close_after_parent_retirement_and_drop_cascade() -> Result<()> {
    let app = gewu(Arc::default())?;
    let store = SqliteStore::open(":memory:").await?;
    let (d, lease) = launch(&store, &app, "close", 1).await?;
    d.spawn("one", "analyst", "task", 10, pending).await?;
    assert!(
        d.spawn("two", "reviewer", "task", 10, unexpected)
            .await
            .is_err()
    );
    store.finish(&lease, "cancelled").await?;
    d.close().await?;
    let (d, _) = launch(&store, &app, "drop", 1).await?;
    let (tx, rx) = tokio::sync::oneshot::channel();
    let (done, retired) = tokio::sync::oneshot::channel();
    d.spawn("one", "analyst", "task", 10, move |ctx| async move {
        tx.send(()).unwrap();
        ctx.cancelled().await;
        done.send(()).unwrap();
        anyhow::bail!("cancelled")
    })
    .await?;
    tokio::time::timeout(Duration::from_secs(3), rx).await??;
    drop(d);
    tokio::time::timeout(Duration::from_secs(3), retired).await??;
    Ok(())
}

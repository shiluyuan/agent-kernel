//! Rust-only storage contract.
//!
//! This test deliberately uses `SqliteStore` directly. It exercises the
//! queue/claim/settle/cancel/recovery lifecycle without starting Node.js or a
//! JavaScript compatibility host.

use agent_kernel_host::{store::SqliteStore, turn::Lease};
use anyhow::Result;
use serde_json::json;
use std::time::Duration;
use tokio::time::sleep;

#[tokio::test]
async fn native_store_queue_claim_settle_cancel_and_recover() -> Result<()> {
    let store = SqliteStore::open(":memory:").await?;

    // enqueue is the durable run admission. A replay of the same request is
    // idempotent and must not create a second execution.
    let queued = Lease::new("owner", "session", "queued-run");
    let first = store
        .begin(&queued, "request-queued", &json!({"prompt":"hello"}))
        .await?;
    assert!(first.created);
    let replay = store
        .begin(&queued, "request-queued", &json!({"prompt":"hello"}))
        .await?;
    assert!(!replay.created);
    assert_eq!(replay.lease, first.lease);

    // A tool claim is committed before dispatch. Replaying it returns the
    // existing receipt and never authorizes a second dispatch.
    let claim = store
        .claim_tool(
            &first.lease,
            "operation-read",
            "read",
            &json!({"path":"README.md"}),
        )
        .await?;
    assert!(claim.claimed);
    assert_eq!(claim.status, "pending");
    let replay_claim = store
        .claim_tool(
            &first.lease,
            "operation-read",
            "read",
            &json!({"path":"README.md"}),
        )
        .await?;
    assert!(!replay_claim.claimed);
    assert_eq!(replay_claim.status, "pending");

    // Settling is idempotent for the same status and payload. The durable
    // receipt is still available after the settlement.
    assert!(
        store
            .settle_tool(
                &first.lease,
                "operation-read",
                "succeeded",
                Some(&json!({"text":"ok"})),
            )
            .await?
    );
    assert!(
        !store
            .settle_tool(
                &first.lease,
                "operation-read",
                "succeeded",
                Some(&json!({"text":"ok"})),
            )
            .await?
    );
    let receipt = store
        .tool_receipt(&first.lease, "operation-read")
        .await?
        .expect("settled receipt");
    assert_eq!(receipt.status, "succeeded");
    assert_eq!(receipt.result, Some(json!({"text":"ok"})));

    // Cancellation before dispatch releases the lease and records a terminal
    // status without fabricating a Worker event.
    let cancelled = Lease::new("owner", "cancel-session", "cancelled-run");
    let cancelled_claim = store
        .begin(&cancelled, "request-cancelled", &json!("cancel me"))
        .await?;
    assert!(
        store
            .reject_before_dispatch(&cancelled_claim.lease, "cancelled")
            .await?
    );
    let cancelled_history = store.history("owner", "cancel-session", 0, 20).await?;
    assert!(cancelled_history.active.is_none());
    assert!(
        cancelled_history.events.iter().any(|event| {
            event["type"] == "run.status" && event["data"]["status"] == "cancelled"
        })
    );

    // Recovery on a fresh Rust store reaps a lease whose TTL elapsed and
    // marks the abandoned run interrupted. No Node process is involved.
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("recovery.sqlite");
    let old = SqliteStore::open(&path).await?;
    let abandoned = Lease::new("owner", "recovery-session", "abandoned-run");
    let abandoned_claim = old
        .begin_with(
            &abandoned,
            "request-abandoned",
            &json!("recover me"),
            1,
            None,
        )
        .await?;
    assert!(abandoned_claim.created);
    drop(old);
    sleep(Duration::from_millis(20)).await;

    let recovered_store = SqliteStore::open(&path).await?;
    let recovered = recovered_store.recover().await?;
    assert_eq!(recovered, vec![abandoned_claim.lease.clone()]);
    let recovered_history = recovered_store
        .history("owner", "recovery-session", 0, 20)
        .await?;
    assert!(recovered_history.active.is_none());
    assert!(recovered_history.events.iter().any(|event| {
        event["type"] == "run.status" && event["data"]["status"] == "interrupted"
    }));

    Ok(())
}

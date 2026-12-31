use agent_kernel_host::{
    store::{SqliteStore, canonical, digest},
    turn::Lease,
};
use anyhow::Result;
use serde_json::{Value, json};

#[test]
fn legacy_json_and_lease_keys_are_generated_from_input() -> Result<()> {
    let data: Value = serde_json::from_str(include_str!("fixtures/legacy-vectors.json"))?;
    let inputs = data["examples"].as_array().unwrap();
    assert_eq!(inputs.len(), 11);
    for case in inputs {
        let raw: Value = serde_json::from_str(case["input"].as_str().unwrap())?;
        assert_eq!(canonical(&raw)?, case["canonical"], "{}", case["id"]);
        assert_eq!(digest(&raw)?, case["digest"], "{}", case["id"]);
    }
    let leases = data["leases"].as_array().unwrap();
    assert_eq!(leases.len(), 4);
    for case in leases {
        let lease: Lease = serde_json::from_value(case["binding"].clone())?;
        assert_eq!(lease.key()?, case["leaseKey"]);
    }
    assert!(canonical(&json!(9007199254740993u64)).is_err());
    Ok(())
}

#[tokio::test]
async fn new_store_is_empty() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    assert_eq!(db.history("a", "s", 0, 10).await?.cursor, 0);
    assert!(db.sessions("a").await?.is_empty());
    Ok(())
}

use agent_kernel_host::store::Audit;
use std::{path::Path, process::Command};

fn fixture() -> (Lease, Vec<Value>) {
    let facts = include_str!("../../../docs/examples/host-trace.jsonl")
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .filter(|v| v["frame"]["method"] == "runtime.event")
        .map(|v| v["frame"]["params"].clone())
        .collect();
    let lease = Lease {
        owner_id: "owner".into(),
        session_id: "s-1".into(),
        run_id: "r-1".into(),
        execution_id: "exec-1".into(),
        epoch: "e-1".into(),
    };
    (lease, facts)
}

async fn run_trace(db: &SqliteStore, lease: &Lease, facts: &[Value]) -> Result<()> {
    assert!(db.begin(lease, "first", &json!("测试")).await?.created);
    assert!(
        db.claim_tool(lease, "op", "read", &json!({}))
            .await?
            .claimed
    );
    db.settle_tool(lease, "op", "succeeded", Some(&json!({"ok":true})))
        .await?;
    for fact in facts {
        let commit = db.commit(lease, fact).await?;
        assert!(commit.inserted);
        let retry = db.commit(lease, fact).await?;
        assert!(!retry.inserted);
        assert!(retry.events.is_empty());
        assert_eq!(retry.cursor, commit.cursor);
    }
    Ok(())
}

#[tokio::test]
async fn complete_trace_requires_authorized_facts_and_exact_source_digests() -> Result<()> {
    let db = SqliteStore::open(":memory:").await?;
    let (lease, mut facts) = fixture();
    run_trace(&db, &lease, &facts).await?;
    assert_eq!(db.audit_log(&lease, None).await?, Audit::DigestsOnly);
    assert_eq!(
        db.audit_log(&lease, Some(facts[..15].to_vec())).await?,
        Audit::Incomplete
    );
    assert_eq!(
        db.audit_log(&lease, Some(facts.clone())).await?,
        Audit::VerifiedClosed
    );
    let history = db.history("owner", "s-1", 0, 100).await?;
    let public = serde_json::to_string(&history)?;
    for private in [
        "notes.txt",
        "hostIdentity",
        "example-machine",
        "native-demo",
        "runtimeSequence",
        "每次提交附运行记录。",
    ] {
        assert!(!public.contains(private));
    }
    assert!(history.active.is_none());
    assert_eq!(
        history.events.last().unwrap()["data"]["status"],
        "succeeded"
    );
    facts[0]["data"]["backend"] = "claude".into();
    assert_eq!(
        db.commit(&lease, &facts[0]).await.unwrap_err().to_string(),
        "CONFLICT"
    );
    assert!(db.audit_log(&lease, Some(facts.clone())).await.is_err());
    facts[0]["runtimeSequence"] = "17".into();
    assert_eq!(
        db.commit(&lease, &facts[0]).await.unwrap_err().to_string(),
        "runtime_event_after_close"
    );
    Ok(())
}

fn node(mode: &str, path: &Path) -> Result<()> {
    let source_root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
    let output = Command::new("node")
        .env("KERNEL_SOURCE_ROOT", source_root)
        .arg("../../target/ts-runtime/rust-fixtures/legacy-roundtrip.mjs")
        .arg(mode)
        .arg(path)
        .output()?;
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(())
}

#[tokio::test]
#[ignore = "interoperability only, requires Node with node:sqlite"]
async fn real_js_database_both_directions() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let (lease, facts) = fixture();
    for js_first in [true, false] {
        let path = dir
            .path()
            .join(if js_first { "legacy.db" } else { "native.db" });
        if js_first {
            node("create", &path)?;
            let old = SqliteStore::open_read_only(&path).await?;
            assert_eq!(
                old.history("owner", "legacy", 0, 10).await?.events[0]["data"]["text"],
                "public"
            );
            assert!(old.recover().await.is_err());
            assert_eq!(
                old.audit_log(&lease, Some(facts.clone())).await?,
                Audit::VerifiedClosed
            );
            drop(old);
            let db = SqliteStore::open(&path).await?;
            let active = db.history("owner", "legacy", 0, 10).await?.active.unwrap();
            assert_eq!(db.audit_log(&active, None).await?, Audit::DigestsOnly);
            assert!(db.heartbeat(&active).await.is_err());
            assert!(
                db.claim_tool(&active, "op", "read", &json!({}))
                    .await
                    .is_err()
            );
            let mut next = lease.clone();
            next.epoch = "e-2".into();
            next.run_id = "r-2".into();
            assert!(db.begin(&next, "second", &json!("next")).await?.created);
            for src in &facts {
                let mut fact = src.clone();
                fact["epoch"] = "e-2".into();
                fact["runId"] = "r-2".into();
                db.commit(&next, &fact).await?;
            }
        } else {
            let db = SqliteStore::open(&path).await?;
            run_trace(&db, &lease, &facts).await?;
        }
        node("verify", &path)?;
        let db = SqliteStore::open(&path).await?;
        assert_eq!(
            db.audit_log(&lease, Some(facts.clone())).await?,
            Audit::VerifiedClosed
        );
        assert_eq!(
            db.tool_receipt(&lease, "op").await?.unwrap().result,
            Some(json!({"ok":true}))
        );
    }
    Ok(())
}

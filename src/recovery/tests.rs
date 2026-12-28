use super::*;
use serde_json::json;
use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::symlink,
};
use uuid::Uuid;

fn identity() -> Binding {
    Binding {
        execution_id: "e".into(),
        epoch: "v1".into(),
        session_id: "s".into(),
        run_id: "r".into(),
    }
}
fn event(n: u64, kind: &str, data: Value) -> Value {
    json!({"eventVersion":1,"scope":"run","executionId":"e","epoch":"v1","sessionId":"s","runId":"r","runtimeSequence":n.to_string(),"type":kind,"data":data})
}
#[test]
fn survives_lost_ack_and_torn_tail_without_reexecuting_tools() -> Result<()> {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let mut log = FileStore::open(&path, identity())?;
    assert!(FileStore::open(&path, identity()).is_err());
    let first = event(1, "run.input_accepted", json!({}));
    assert!(log.commit(&first)?);
    let second = event(2, "tool.started", json!({"callId":"write","name":"save"}));
    assert!(log.commit(&second)?);
    let approval = event(
        3,
        "approval.requested",
        json!({"requestId":"a","title":"Save?","options":[{"id":"yes","label":"OK","scope":"once","effect":"allow"}]}),
    );
    assert!(log.commit(&approval)?);
    drop(log);
    OpenOptions::new()
        .append(true)
        .open(&path)?
        .write_all(b"{\"version\":")?;
    let mut other = identity();
    other.epoch = "v2".into();
    assert!(FileStore::open(&path, other).is_err());
    let mut log = FileStore::open(&path, identity())?;
    assert_eq!(log.checkpoint().through, 3);
    assert!(log.checkpoint().pending_approvals.contains("a"));
    assert!(log.checkpoint().unresolved_calls.contains("write"));
    assert!(!log.commit(&second)?);
    let mut bad = second.clone();
    bad["data"]["name"] = json!("delete");
    assert!(log.commit(&bad).is_err());
    let end = event(
        6,
        "run.closed",
        json!({"outcome":"interrupted","cleanup":"confirmed"}),
    );
    assert!(log.commit(&end).is_err());
    log.commit(&event(
        4,
        "approval.resolved",
        json!({"requestId":"a","optionId":"yes"}),
    ))?;
    log.commit(&event(
        5,
        "tool.completed",
        json!({"callId":"write","status":"unknown"}),
    ))?;
    log.commit(&end)?;
    drop(log);
    let mut restored = FileStore::open(&path, identity())?;
    assert_eq!(restored.checkpoint().phase, Phase::Closed);
    assert!(restored.checkpoint().pending_approvals.is_empty());
    assert!(restored.checkpoint().unresolved_calls.contains("write"));
    assert!(!restored.commit(&end)?);
    let mut out = vec![];
    restored.replay(4, |e| {
        out.push(e["type"].clone());
        Ok(())
    })?;
    assert_eq!(out, vec!["tool.completed", "run.closed"]);
    assert!(
        restored
            .commit(&event(7, "run.input_accepted", json!({})))
            .is_err()
    );
    fs::remove_file(path)?;
    Ok(())
}

#[test]
fn rejects_corrupt_records_and_cross_lease_events() -> Result<()> {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let via = path.with_extension("link");
    let mut log = FileStore::open(&path, identity())?;
    let mut end = event(
        1,
        "run.closed",
        json!({"outcome":"succeeded","cleanup":"confirmed"}),
    );
    assert!(log.commit(&end).is_err());
    end["epoch"] = json!("old");
    end["data"]["outcome"] = json!("cancelled");
    assert!(log.commit(&end).is_err());
    end["epoch"] = json!("v1");
    assert!(log.commit(&end)?);
    drop(log);
    symlink(&path, &via)?;
    assert!(FileStore::open(&via, identity()).is_err());
    fs::remove_file(via)?;
    OpenOptions::new()
        .append(true)
        .open(&path)?
        .write_all(b"{}\n")?;
    assert!(FileStore::open(&path, identity()).is_err());
    fs::remove_file(path)?;
    Ok(())
}

#[test]
fn a_failed_engine_cannot_be_replayed_as_success() -> Result<()> {
    let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
    let mut log = FileStore::open(&path, identity())?;
    log.commit(&event(1, "run.input_accepted", json!({})))?;
    log.commit(&event(2, "run.native_ended", json!({"outcome":"failed"})))?;
    drop(log);
    let mut log = FileStore::open(&path, identity())?;
    assert!(
        log.commit(&event(
            3,
            "run.closed",
            json!({"outcome":"succeeded","cleanup":"confirmed"})
        ))
        .is_err()
    );
    assert_eq!(log.checkpoint().through, 2);
    log.commit(&event(
        3,
        "run.closed",
        json!({"outcome":"interrupted","cleanup":"unconfirmed"}),
    ))?;
    fs::remove_file(path)?;
    Ok(())
}

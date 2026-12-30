use super::*;

fn route(scope: &str, profile: &str) -> Route {
    Route {
        scope: scope.into(),
        actor: "a".into(),
        profile: profile.into(),
    }
}

#[test]
fn owner_scopes_are_independent_and_share_the_host_limit() {
    let mut manager = Manager::new(2).unwrap();
    let first = manager.open(route("A/session", "v1"), false).unwrap();
    let second = manager.open(route("B/session", "v1"), false).unwrap();
    manager.opening(&first, false, true).unwrap();
    assert_eq!(manager.stats()["opening"], 1);
    for (scope, profile, reason) in [
        ("A/session", "v2", "RUNTIME_PROFILE_CONFLICT"),
        ("A/session", "v1", "RUNTIME_SESSION_BUSY"),
        ("B/session", "v1", "RUNTIME_SESSION_BUSY"),
        ("C/session", "v1", "RUNTIME_MANAGER_LIMIT"),
    ] {
        assert_eq!(manager.open(route(scope, profile), false), Err(reason));
    }
    manager.release(&second);
    assert_eq!(manager.stats()["active"], 1);
    manager.release(&first);
    assert_eq!(manager.stats()["sessions"], 0);
}

#[test]
fn rollback_and_retirement_are_scoped_to_the_exact_generation() {
    let mut manager = Manager::new(1).unwrap();
    let old = manager.open(route("A", "v1"), false).unwrap();
    manager.opening(&old, false, true).unwrap();
    let mut other_actor = route("A", "v2");
    other_actor.actor = "b".into();
    for target in [other_actor, route("B", "v2")] {
        assert_eq!(
            manager.preview(&old, target, true, false),
            Err("RUNTIME_CONTINUATION_SCOPE")
        );
    }
    let target = route("A", "v2");
    let (stale, _) = manager.preview(&old, target.clone(), true, false).unwrap();
    assert_eq!(manager.commit(&stale, true), Err(CANCELLED));
    manager.rollback(&stale);
    let (next, source) = manager.preview(&old, target.clone(), false, true).unwrap();
    assert_eq!(source, "transcript");
    manager.rollback(&stale);
    assert_eq!(manager.commit(&stale, false), Err(UNKNOWN));
    manager.commit(&next, false).unwrap();
    // A replacement may complete admission while the previous generation is
    // still draining. The old release remains fenced to its own generation.
    manager.opening(&next, false, false).unwrap();
    manager.opening(&next, false, true).unwrap();
    assert_eq!(
        manager.open(target.clone(), false),
        Err("RUNTIME_SESSION_BUSY")
    );
    assert_eq!(
        manager.open(route("B", "v2"), false),
        Err("RUNTIME_MANAGER_LIMIT")
    );
    manager.release(&old);
    manager.retire(&old);
    manager.release(&old);
    assert_eq!(manager.stats()["active"], 1);
    assert_eq!(manager.preview(&old, target, true, false), Err(UNKNOWN));
    manager.retire(&next);
    manager.release(&next);
    assert_eq!(manager.stats()["sessions"], 0);
}

#[test]
fn close_revokes_both_pending_previews_and_pending_openings() {
    let mut manager = Manager::new(2).unwrap();
    let old = manager.open(route("A", "v1"), false).unwrap();
    manager.opening(&old, false, true).unwrap();
    let (next, _) = manager
        .preview(&old, route("A", "v2"), true, false)
        .unwrap();
    let pending = manager.open(route("B", "v1"), false).unwrap();
    manager.close();
    manager.close();
    assert_eq!(manager.commit(&next, false), Err(CLOSED));
    assert_eq!(manager.opening(&pending, false, true), Err(CLOSED));
    manager.release(&old);
    manager.rollback(&next);
    manager.release(&pending);
    assert_eq!(manager.stats()["sessions"], 0);
    assert_eq!(manager.open(route("C", "v1"), false), Err(CLOSED));
}

#[test]
fn dispatch_lifecycle_is_standalone_from_the_node_adapter() -> anyhow::Result<()> {
    // The manager is a portable Rust decision module. This exercises the same
    // JSON entry point used by the Wasm host profile, without importing Node,
    // process handles, callbacks or a JavaScript policy instance.
    let mut manager = Manager::default();
    assert_eq!(manager.call("init", json!(2))?, Value::Null);
    let lease = manager.call(
        "open",
        json!([{"scope":"owner/session","actor":"actor","profile":"profile"}, false]),
    )?;
    assert_eq!(lease["scope"], "owner/session");
    assert_eq!(
        manager.call("ready", json!([lease.clone(), false]))?,
        Value::Null
    );
    assert_eq!(manager.call("stats", Value::Null)?["active"], 1);
    manager.call("retire", lease.clone())?;
    manager.call("release", lease)?;
    assert_eq!(manager.call("stats", Value::Null)?["sessions"], 0);
    Ok(())
}

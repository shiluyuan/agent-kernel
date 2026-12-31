use agent_kernel_fleet::{
    FleetError, FleetEventKind, FleetQuotas, FleetScheduler, JoinStatus, JoinStrategy, LaneKind,
    NodeCapacity, NodeHeartbeat, NodeRegistration, ResourceBudget, RunSpec, RunStatus,
};

fn scheduler() -> FleetScheduler {
    FleetScheduler::new(FleetQuotas {
        tenant_max_active: 8,
        user_max_active: 8,
        bot_max_active: 8,
        session_max_active: 8,
        harness_max_active: 8,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 4,
    })
}

fn node(id: &str, memory_mib: u64) -> NodeRegistration {
    NodeRegistration {
        node_id: id.into(),
        kernel_version: "0.9-test".into(),
        host_version: "0.9-test".into(),
        harnesses: vec!["codex".into()],
        capacity: NodeCapacity {
            max_active_runs: 4,
            memory_mib,
        },
        now_ms: 0,
    }
}

fn spec(id: &str, tenant: &str) -> RunSpec {
    RunSpec {
        run_id: id.into(),
        idempotency_key: format!("idem-{id}"),
        tenant_id: tenant.into(),
        user_id: format!("user-{tenant}"),
        bot_id: "bot".into(),
        task_id: format!("task-{id}"),
        session_id: format!("session-{id}"),
        harness_id: "codex".into(),
        workspace_ref: None,
        workspace_write: false,
        parent_run_id: None,
        root_run_id: id.into(),
        context_snapshot_id: format!("context-{id}"),
        runtime_revision: "runtime-v1".into(),
        revision: 1,
        priority: 1,
        lane_kind: LaneKind::BackgroundTask,
        budget: ResourceBudget::default(),
        depth: 0,
    }
}

fn child_spec(id: &str, parent: &str, tenant: &str) -> RunSpec {
    let mut child = spec(id, tenant);
    child.parent_run_id = Some(parent.into());
    child.root_run_id = parent.into();
    child.depth = 1;
    child.budget = ResourceBudget {
        cpu_ms: 1_000,
        memory_mib: 128,
        pids: 4,
        file_bytes: 1_024,
        file_count: 10,
        network_bytes: 1_024,
        tool_slots: 1,
        max_wall_time_ms: 10_000,
        max_child_runs: 1,
        max_depth: 1,
    };
    child
}

fn lease(scheduler: &FleetScheduler, id: &str) -> agent_kernel_fleet::RunLease {
    let run = scheduler.run(id).expect("run");
    agent_kernel_fleet::RunLease {
        run_id: id.into(),
        node_id: run.node_id.clone().expect("admitted node"),
        epoch: run.lease_epoch,
        revision: run.spec.revision,
    }
}

#[test]
fn join_strategies_keep_partial_results_and_failure_reasons() {
    let mut scheduler = scheduler();
    scheduler.register_node(node("node-a", 16 * 1024)).unwrap();
    scheduler.create_run(spec("parent", "tenant-a")).unwrap();
    scheduler
        .create_run(child_spec("failed", "parent", "tenant-a"))
        .unwrap();
    scheduler
        .create_run(child_spec("succeeded", "parent", "tenant-a"))
        .unwrap();

    let failed = lease(&scheduler, "failed");
    scheduler.start(&failed).unwrap();
    scheduler.fail(&failed, "CHILD_FAILED".into()).unwrap();
    let succeeded = lease(&scheduler, "succeeded");
    scheduler.start(&succeeded).unwrap();
    scheduler
        .complete(&succeeded, Some("result-ok".into()))
        .unwrap();

    let all = scheduler.join("parent", JoinStrategy::All).unwrap();
    assert_eq!(all.status, JoinStatus::Failed);
    assert_eq!(all.failed_runs, ["failed"]);
    assert_eq!(all.result_refs, ["result-ok"]);

    let collect = scheduler
        .join("parent", JoinStrategy::CollectSuccess)
        .unwrap();
    assert_eq!(collect.status, JoinStatus::Completed);
    assert!(collect.partial);
    assert_eq!(collect.result_refs, ["result-ok"]);
    assert!(scheduler.events_since(0).any(|event| {
        event.kind == FleetEventKind::RunJoined && event.run_id.as_deref() == Some("parent")
    }));
}

#[test]
fn child_depth_and_tenant_relationships_are_server_fenced() {
    let mut scheduler = scheduler();
    scheduler.register_node(node("node-a", 16 * 1024)).unwrap();
    scheduler.create_run(spec("parent", "tenant-a")).unwrap();
    scheduler
        .create_run(child_spec("child", "parent", "tenant-a"))
        .unwrap();

    let mut deep = child_spec("grandchild", "child", "tenant-a");
    deep.depth = 2;
    deep.root_run_id = "parent".into();
    assert_eq!(
        scheduler.create_run(deep),
        Err(FleetError::ParentDepthExceeded)
    );

    let mut foreign = child_spec("foreign", "parent", "tenant-b");
    foreign.root_run_id = "parent".into();
    assert_eq!(
        scheduler.create_run(foreign),
        Err(FleetError::RevisionMismatch)
    );

    let mut wrong_root = child_spec("wrong-root", "parent", "tenant-a");
    wrong_root.root_run_id = "other-root".into();
    assert_eq!(
        scheduler.create_run(wrong_root),
        Err(FleetError::RevisionMismatch)
    );
}

#[test]
fn stale_heartbeat_and_insufficient_capacity_fail_closed() {
    let mut scheduler = scheduler();
    scheduler.register_node(node("node-a", 128)).unwrap();
    assert_eq!(
        scheduler.heartbeat(NodeHeartbeat {
            node_id: "node-a".into(),
            now_ms: 1,
            active_runs: 5,
            queue_len: 0,
            memory_used_mib: 0,
            draining: false,
        }),
        Err(FleetError::InvalidHeartbeat)
    );
    scheduler
        .heartbeat(NodeHeartbeat {
            node_id: "node-a".into(),
            now_ms: 10,
            active_runs: 0,
            queue_len: 0,
            memory_used_mib: 0,
            draining: false,
        })
        .unwrap();
    assert_eq!(
        scheduler.heartbeat(NodeHeartbeat {
            node_id: "node-a".into(),
            now_ms: 9,
            active_runs: 0,
            queue_len: 0,
            memory_used_mib: 0,
            draining: false,
        }),
        Err(FleetError::InvalidHeartbeat)
    );

    let mut run = spec("too-large", "tenant-a");
    run.budget.memory_mib = 256;
    let created = scheduler.create_run(run).unwrap();
    assert_eq!(created.status, RunStatus::Queued);
    assert_eq!(scheduler.queued_runs().count(), 1);
}

#[test]
fn event_cursor_returns_only_new_sequences_without_duplicates() {
    let mut scheduler = scheduler();
    scheduler.register_node(node("node-a", 16 * 1024)).unwrap();
    scheduler.create_run(spec("run", "tenant-a")).unwrap();
    let first: Vec<_> = scheduler
        .events_since(0)
        .map(|event| event.sequence)
        .collect();
    assert!(!first.is_empty());
    let cursor = first[first.len() / 2];
    let replay: Vec<_> = scheduler
        .events_since(cursor)
        .map(|event| event.sequence)
        .collect();
    assert!(replay.iter().all(|sequence| *sequence > cursor));
    assert_eq!(
        replay,
        first
            .iter()
            .copied()
            .filter(|sequence| *sequence > cursor)
            .collect::<Vec<_>>()
    );
}

#[test]
fn bounded_event_pages_keep_global_cursor_and_tenant_isolation() {
    let mut scheduler = scheduler();
    scheduler.register_node(node("node-a", 16 * 1024)).unwrap();
    scheduler
        .create_run(spec("tenant-a-run", "tenant-a"))
        .unwrap();
    scheduler
        .create_run(spec("tenant-b-run", "tenant-b"))
        .unwrap();

    let first = scheduler.event_page(0, 1, Some("tenant-a")).unwrap();
    assert_eq!(first.events.len(), 1);
    assert!(
        !first
            .events
            .iter()
            .any(|event| event.tenant_id == "tenant-b")
    );
    assert!(first.has_more);
    let second = scheduler
        .event_page(first.next_cursor, 100, Some("tenant-a"))
        .unwrap();
    assert!(
        second
            .events
            .iter()
            .all(|event| event.tenant_id == "tenant-a")
    );
    assert!(
        second
            .events
            .windows(2)
            .all(|events| events[0].sequence < events[1].sequence)
    );
    assert_eq!(
        scheduler.event_page(scheduler.snapshot().sequence + 1, 10, None),
        Err(FleetError::InvalidEventCursor)
    );
}

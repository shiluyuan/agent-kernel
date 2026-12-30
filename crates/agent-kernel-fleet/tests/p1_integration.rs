use agent_kernel_fleet::{
    FleetError, FleetEventKind, FleetQuotas, FleetScheduler, JoinStatus, JoinStrategy, LaneKind,
    NodeCapacity, NodeRegistration, ResourceBudget, ResourceUsage, RunLease, RunSpec, RunStatus,
};

fn scheduler() -> FleetScheduler {
    FleetScheduler::new(FleetQuotas {
        tenant_max_active: 1,
        user_max_active: 8,
        bot_max_active: 8,
        session_max_active: 8,
        harness_max_active: 8,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 2,
    })
}

fn node(id: &str, harnesses: &[&str], max_active: u32) -> NodeRegistration {
    NodeRegistration {
        node_id: id.into(),
        kernel_version: "0.9-test".into(),
        host_version: "0.9-test".into(),
        harnesses: harnesses.iter().map(|h| (*h).into()).collect(),
        capacity: NodeCapacity {
            max_active_runs: max_active,
            memory_mib: 16 * 1024,
        },
        now_ms: 0,
    }
}

fn spec(id: &str, tenant: &str, harness: &str) -> RunSpec {
    RunSpec {
        run_id: id.into(),
        idempotency_key: format!("idem-{id}"),
        tenant_id: tenant.into(),
        user_id: format!("user-{tenant}"),
        bot_id: "shared-bot".into(),
        task_id: format!("task-{id}"),
        session_id: format!("session-{id}"),
        harness_id: harness.into(),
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

fn lease(scheduler: &FleetScheduler, id: &str) -> RunLease {
    let run = scheduler.run(id).expect("run");
    RunLease {
        run_id: id.into(),
        node_id: run.node_id.clone().expect("admitted node"),
        epoch: run.lease_epoch,
        revision: run.spec.revision,
    }
}

#[test]
fn routes_runs_by_harness_across_two_nodes_and_keeps_event_order() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-codex", &["codex"], 2))
        .unwrap();
    scheduler
        .register_node(node("node-dsh", &["dsh"], 2))
        .unwrap();

    let codex = scheduler
        .create_run(spec("codex-run", "tenant-a", "codex"))
        .unwrap();
    let dsh = scheduler
        .create_run(spec("dsh-run", "tenant-b", "dsh"))
        .unwrap();
    assert_eq!(codex.node_id.as_deref(), Some("node-codex"));
    assert_eq!(dsh.node_id.as_deref(), Some("node-dsh"));

    let codex_lease = lease(&scheduler, "codex-run");
    scheduler.start(&codex_lease).unwrap();
    scheduler
        .complete(&codex_lease, Some("codex-result".into()))
        .unwrap();
    let dsh_lease = lease(&scheduler, "dsh-run");
    scheduler.start(&dsh_lease).unwrap();
    scheduler
        .complete(&dsh_lease, Some("dsh-result".into()))
        .unwrap();

    assert_eq!(
        scheduler.run("codex-run").unwrap().status,
        RunStatus::Completed
    );
    assert_eq!(
        scheduler.run("dsh-run").unwrap().status,
        RunStatus::Completed
    );
    let events: Vec<_> = scheduler.events_since(0).collect();
    assert!(
        events
            .windows(2)
            .all(|pair| pair[0].sequence < pair[1].sequence)
    );
    assert!(events.iter().any(|event| {
        event.kind == FleetEventKind::RunCompleted && event.run_id.as_deref() == Some("codex-run")
    }));
}

#[test]
fn lost_node_recovery_reassigns_to_a_live_node_and_fences_old_lease() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 2))
        .unwrap();
    scheduler
        .register_node(node("node-b", &["codex"], 2))
        .unwrap();
    scheduler
        .heartbeat(agent_kernel_fleet::NodeHeartbeat {
            node_id: "node-b".into(),
            now_ms: 10_000,
            active_runs: 0,
            queue_len: 0,
            memory_used_mib: 0,
            draining: false,
        })
        .unwrap();
    scheduler
        .create_run(spec("run-1", "tenant-a", "codex"))
        .unwrap();
    let old = lease(&scheduler, "run-1");
    scheduler.start(&old).unwrap();

    let affected = scheduler.recover_lost_nodes(10_001, 10_000);
    assert_eq!(affected, ["run-1"]);
    assert_eq!(
        scheduler.run("run-1").unwrap().status,
        RunStatus::Interrupted
    );
    assert!(scheduler.node("node-a").unwrap().draining);

    let reassigned = scheduler.reassign("run-1", 1).unwrap();
    assert_eq!(reassigned.node_id.as_deref(), Some("node-b"));
    let current = lease(&scheduler, "run-1");
    assert_eq!(
        scheduler.complete(&old, Some("late".into())),
        Err(agent_kernel_fleet::FleetError::StaleLease)
    );
    scheduler.start(&current).unwrap();
    scheduler
        .complete(&current, Some("recovered".into()))
        .unwrap();
    assert_eq!(
        scheduler.run("run-1").unwrap().result_ref.as_deref(),
        Some("recovered")
    );
    assert!(
        scheduler
            .events_since(0)
            .any(|event| event.kind == FleetEventKind::NodeLost)
    );
    assert!(
        scheduler
            .events_since(0)
            .any(|event| event.kind == FleetEventKind::RunReassigned)
    );
}

#[test]
fn draining_node_rejects_new_admission_while_existing_runs_remain_observable() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 1))
        .unwrap();
    scheduler
        .register_node(node("node-b", &["codex"], 1))
        .unwrap();
    scheduler
        .create_run(spec("run-a", "tenant-a", "codex"))
        .unwrap();
    let affected = scheduler.drain_node("node-a").unwrap();
    assert_eq!(affected, ["run-a"]);

    let next = scheduler
        .create_run(spec("run-b", "tenant-b", "codex"))
        .unwrap();
    assert_eq!(next.node_id.as_deref(), Some("node-b"));
    assert_eq!(scheduler.run("run-a").unwrap().status, RunStatus::Admitted);
}

#[test]
fn tenant_quota_backpressures_then_dispatches_after_release() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 1))
        .unwrap();
    scheduler
        .register_node(node("node-b", &["codex"], 1))
        .unwrap();
    scheduler
        .create_run(spec("run-a", "same-tenant", "codex"))
        .unwrap();
    scheduler
        .create_run(spec("run-b", "same-tenant", "codex"))
        .unwrap();
    assert_eq!(scheduler.run("run-b").unwrap().status, RunStatus::Queued);

    let first = lease(&scheduler, "run-a");
    scheduler.start(&first).unwrap();
    scheduler.complete(&first, Some("first".into())).unwrap();
    assert_eq!(scheduler.run("run-b").unwrap().status, RunStatus::Admitted);
    assert!(scheduler.run("run-b").unwrap().node_id.is_some());
}

#[test]
fn bot_quota_backpressures_independent_sessions() {
    let mut scheduler = FleetScheduler::new(FleetQuotas {
        tenant_max_active: 8,
        user_max_active: 8,
        bot_max_active: 1,
        session_max_active: 8,
        harness_max_active: 8,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 2,
    });
    scheduler
        .register_node(node("node-a", &["codex"], 2))
        .unwrap();
    scheduler
        .create_run(spec("bot-1", "tenant-a", "codex"))
        .unwrap();
    let mut second = spec("bot-2", "tenant-b", "codex");
    second.session_id = "different-session".into();
    scheduler.create_run(second).unwrap();
    assert_eq!(scheduler.run("bot-2").unwrap().status, RunStatus::Queued);
    let first = lease(&scheduler, "bot-1");
    scheduler.start(&first).unwrap();
    scheduler.complete(&first, Some("done".into())).unwrap();
    assert_eq!(scheduler.run("bot-2").unwrap().status, RunStatus::Admitted);
}

#[test]
fn foreground_session_quota_backpressures_same_session_only() {
    let mut scheduler = FleetScheduler::new(FleetQuotas {
        tenant_max_active: 8,
        user_max_active: 8,
        bot_max_active: 8,
        session_max_active: 1,
        harness_max_active: 8,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 2,
    });
    scheduler
        .register_node(node("node-a", &["codex"], 2))
        .unwrap();
    let mut first = spec("session-1", "tenant-a", "codex");
    first.lane_kind = LaneKind::ForegroundChat;
    first.session_id = "same-session".into();
    scheduler.create_run(first).unwrap();
    let mut second = spec("session-2", "tenant-a", "codex");
    second.lane_kind = LaneKind::ForegroundChat;
    second.session_id = "same-session".into();
    scheduler.create_run(second).unwrap();
    assert_eq!(
        scheduler.run("session-2").unwrap().status,
        RunStatus::Queued
    );
}

#[test]
fn harness_quota_backpressures_same_harness_but_allows_other_harness() {
    let mut scheduler = FleetScheduler::new(FleetQuotas {
        tenant_max_active: 8,
        user_max_active: 8,
        bot_max_active: 8,
        session_max_active: 8,
        harness_max_active: 1,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 2,
    });
    scheduler
        .register_node(node("node-a", &["codex", "dsh"], 2))
        .unwrap();
    scheduler
        .create_run(spec("codex-1", "tenant-a", "codex"))
        .unwrap();
    scheduler
        .create_run(spec("codex-2", "tenant-b", "codex"))
        .unwrap();
    scheduler
        .create_run(spec("dsh-1", "tenant-c", "dsh"))
        .unwrap();
    assert_eq!(scheduler.run("codex-2").unwrap().status, RunStatus::Queued);
    assert_eq!(scheduler.run("dsh-1").unwrap().status, RunStatus::Admitted);
}

#[test]
fn workspace_writer_quota_blocks_only_conflicting_writers() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 2))
        .unwrap();
    let mut first = spec("writer-1", "tenant-a", "codex");
    first.workspace_ref = Some("repo-a".into());
    first.workspace_write = true;
    scheduler.create_run(first).unwrap();
    let mut second = spec("writer-2", "tenant-b", "codex");
    second.workspace_ref = Some("repo-a".into());
    second.workspace_write = true;
    scheduler.create_run(second).unwrap();
    let mut independent = spec("writer-3", "tenant-c", "codex");
    independent.workspace_ref = Some("repo-b".into());
    independent.workspace_write = true;
    scheduler.create_run(independent).unwrap();
    assert_eq!(scheduler.run("writer-2").unwrap().status, RunStatus::Queued);
    assert_eq!(
        scheduler.run("writer-3").unwrap().status,
        RunStatus::Admitted
    );
}

#[test]
fn resource_limit_fences_run_and_releases_node_capacity() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 1))
        .unwrap();
    let mut run = spec("resource-run", "tenant-a", "codex");
    run.budget.file_count = 1;
    scheduler.create_run(run).unwrap();
    let active = lease(&scheduler, "resource-run");
    scheduler.start(&active).unwrap();

    let error = scheduler
        .consume(
            &active,
            ResourceUsage {
                file_count: 2,
                ..ResourceUsage::default()
            },
        )
        .expect_err("exceeding the file budget must interrupt the run");
    assert_eq!(
        error,
        agent_kernel_fleet::FleetError::QuotaExceeded("resource_budget")
    );
    assert_eq!(
        scheduler.run("resource-run").unwrap().status,
        RunStatus::Interrupted
    );
    assert_eq!(scheduler.node("node-a").unwrap().active_runs, 0);
    assert_eq!(
        scheduler.complete(&active, Some("late".into())),
        Err(agent_kernel_fleet::FleetError::StaleLease)
    );
}

#[test]
fn parent_children_join_and_cancel_cascade_preserve_relationships() {
    let mut scheduler = FleetScheduler::new(FleetQuotas {
        tenant_max_active: 8,
        ..FleetQuotas::default()
    });
    scheduler
        .register_node(node("node-a", &["codex"], 2))
        .unwrap();
    scheduler
        .register_node(node("node-b", &["codex"], 2))
        .unwrap();

    let parent = scheduler
        .create_run(spec("parent", "tenant-a", "codex"))
        .unwrap();
    let mut child_a = spec("child-a", "tenant-a", "codex");
    child_a.budget = ResourceBudget {
        cpu_ms: 1_000,
        memory_mib: 128,
        pids: 4,
        file_bytes: 1_024,
        file_count: 10,
        network_bytes: 1_024,
        tool_slots: 1,
        max_wall_time_ms: 10_000,
        max_child_runs: 0,
        max_depth: 1,
    };
    child_a.parent_run_id = Some("parent".into());
    child_a.root_run_id = "parent".into();
    child_a.depth = 1;
    let child_budget = child_a.budget.clone();
    scheduler.create_run(child_a).unwrap();
    let mut child_b = spec("child-b", "tenant-a", "codex");
    child_b.budget = child_budget;
    child_b.parent_run_id = Some("parent".into());
    child_b.root_run_id = "parent".into();
    child_b.depth = 1;
    child_b.session_id = "child-session-b".into();
    scheduler.create_run(child_b).unwrap();

    let first = lease(&scheduler, "child-a");
    scheduler.start(&first).unwrap();
    scheduler
        .complete(&first, Some("child-a-result".into()))
        .unwrap();
    let joined = scheduler.join("parent", JoinStrategy::All).unwrap();
    assert_eq!(joined.status, JoinStatus::Pending);
    assert_eq!(joined.result_refs, ["child-a-result"]);

    let cancelled = scheduler.cancel("parent", parent.spec.revision).unwrap();
    assert_eq!(cancelled, ["child-b"]);
    assert_eq!(
        scheduler.run("child-a").unwrap().status,
        RunStatus::Completed
    );
    assert_eq!(
        scheduler.run("child-b").unwrap().status,
        RunStatus::Cancelled
    );
    assert_eq!(
        scheduler.run("parent").unwrap().status,
        RunStatus::Cancelled
    );
    assert!(scheduler.events_since(0).any(|event| {
        event.kind == FleetEventKind::RunCancelled && event.run_id.as_deref() == Some("child-b")
    }));
}

#[test]
fn resource_budget_emits_warning_then_fences_run_on_overage() {
    let mut scheduler = scheduler();
    scheduler
        .register_node(node("node-a", &["codex"], 1))
        .unwrap();
    let mut run = spec("budget-run", "tenant-a", "codex");
    run.budget.cpu_ms = 100;
    run.budget.file_bytes = 100;
    scheduler.create_run(run).unwrap();
    let lease = lease(&scheduler, "budget-run");

    scheduler.start(&lease).unwrap();
    scheduler
        .consume(
            &lease,
            ResourceUsage {
                cpu_ms: 80,
                file_bytes: 80,
                ..ResourceUsage::default()
            },
        )
        .unwrap();
    assert!(scheduler.events_since(0).any(|event| {
        event.kind == FleetEventKind::ResourceWarning
            && event.run_id.as_deref() == Some("budget-run")
    }));

    assert_eq!(
        scheduler.consume(
            &lease,
            ResourceUsage {
                cpu_ms: 21,
                ..ResourceUsage::default()
            },
        ),
        Err(FleetError::QuotaExceeded("resource_budget"))
    );
    assert_eq!(
        scheduler.run("budget-run").unwrap().status,
        RunStatus::Interrupted
    );
    assert_eq!(scheduler.node("node-a").unwrap().active_runs, 0);
    assert_eq!(
        scheduler.complete(&lease, Some("late".into())),
        Err(FleetError::StaleLease)
    );
    assert!(scheduler.events_since(0).any(|event| {
        event.kind == FleetEventKind::ResourceExceeded
            && event.run_id.as_deref() == Some("budget-run")
    }));
}

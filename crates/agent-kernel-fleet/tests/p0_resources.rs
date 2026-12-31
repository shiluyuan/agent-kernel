use agent_kernel_fleet::{
    FleetError, FleetEventKind, FleetQuotas, FleetScheduler, LaneKind, NodeCapacity,
    NodeRegistration, ResourceBudget, ResourceUsage, RunLease, RunSpec, RunStatus,
};

fn scheduler() -> FleetScheduler {
    FleetScheduler::new(FleetQuotas {
        tenant_max_active: 4,
        user_max_active: 4,
        bot_max_active: 4,
        session_max_active: 4,
        harness_max_active: 4,
        workspace_max_writers: 1,
        parent_max_children: 4,
        node_max_active: 1,
    })
}

fn run(id: &str) -> RunSpec {
    RunSpec {
        run_id: id.into(),
        idempotency_key: format!("idem-{id}"),
        tenant_id: "tenant-a".into(),
        user_id: "user-a".into(),
        bot_id: "bot-a".into(),
        task_id: format!("task-{id}"),
        session_id: format!("session-{id}"),
        harness_id: "codex".into(),
        workspace_ref: Some("workspace-a".into()),
        workspace_write: true,
        parent_run_id: None,
        root_run_id: id.into(),
        context_snapshot_id: format!("context-{id}"),
        runtime_revision: "runtime-v1".into(),
        revision: 1,
        priority: 1,
        lane_kind: LaneKind::BackgroundTask,
        budget: ResourceBudget {
            cpu_ms: 10,
            memory_mib: 10,
            pids: 2,
            file_bytes: 10,
            file_count: 2,
            network_bytes: 10,
            tool_slots: 1,
            max_wall_time_ms: 1000,
            max_child_runs: 0,
            max_depth: 0,
        },
        depth: 0,
    }
}

fn register_node(scheduler: &mut FleetScheduler) {
    scheduler
        .register_node(NodeRegistration {
            node_id: "node-a".into(),
            kernel_version: "0.9-test".into(),
            host_version: "0.9-test".into(),
            harnesses: vec!["codex".into()],
            capacity: NodeCapacity {
                max_active_runs: 1,
                memory_mib: 1024,
            },
            now_ms: 0,
        })
        .unwrap();
}

fn admit_and_start(scheduler: &mut FleetScheduler, run_id: &str) -> RunLease {
    let record = scheduler.run(run_id).unwrap();
    let lease = RunLease {
        run_id: run_id.into(),
        node_id: record.node_id.clone().unwrap(),
        epoch: record.lease_epoch,
        revision: record.spec.revision,
    };
    scheduler.start(&lease).unwrap();
    lease
}

#[test]
fn resource_overflow_interrupts_run_and_releases_workspace_and_node() {
    let dimensions = [
        ResourceUsage {
            cpu_ms: 11,
            ..ResourceUsage::default()
        },
        ResourceUsage {
            memory_mib: 11,
            ..ResourceUsage::default()
        },
        ResourceUsage {
            file_bytes: 11,
            ..ResourceUsage::default()
        },
        ResourceUsage {
            file_count: 3,
            ..ResourceUsage::default()
        },
    ];

    for (index, usage) in dimensions.into_iter().enumerate() {
        let mut scheduler = scheduler();
        register_node(&mut scheduler);
        let run_id = format!("resource-{index}");
        scheduler.create_run(run(&run_id)).unwrap();
        let lease = admit_and_start(&mut scheduler, &run_id);

        assert_eq!(
            scheduler.consume(&lease, usage),
            Err(FleetError::QuotaExceeded("resource_budget"))
        );
        let record = scheduler.run(&run_id).unwrap();
        assert_eq!(record.status, RunStatus::Interrupted);
        assert_eq!(
            record.error_code.as_deref(),
            Some("RESOURCE_LIMIT_EXCEEDED")
        );
        assert_eq!(record.node_id, None);
        assert_eq!(scheduler.node("node-a").unwrap().active_runs, 0);
        let replacement_id = format!("replacement-{index}");
        scheduler.create_run(run(&replacement_id)).unwrap();
        assert_eq!(
            scheduler.run(&replacement_id).unwrap().status,
            RunStatus::Admitted,
            "resource cleanup must release the Workspace writer and node slot"
        );
        assert!(scheduler.events_since(0).any(|event| {
            event.kind == FleetEventKind::ResourceExceeded
                && event.run_id.as_deref() == Some(run_id.as_str())
        }));
        assert_eq!(
            scheduler.complete(&lease, Some("late".into())),
            Err(FleetError::StaleLease)
        );
    }
}

#[test]
fn resource_warning_is_emitted_before_a_limit_is_reached() {
    let mut scheduler = scheduler();
    register_node(&mut scheduler);
    scheduler.create_run(run("warning")).unwrap();
    let lease = admit_and_start(&mut scheduler, "warning");
    scheduler
        .consume(
            &lease,
            ResourceUsage {
                cpu_ms: 8,
                file_count: 1,
                ..ResourceUsage::default()
            },
        )
        .unwrap();
    assert_eq!(scheduler.run("warning").unwrap().status, RunStatus::Active);
    assert!(scheduler.events_since(0).any(|event| {
        event.kind == FleetEventKind::ResourceWarning && event.run_id.as_deref() == Some("warning")
    }));
}

#[test]
fn snapshot_restore_fences_old_leases_and_requeues_inflight_runs() {
    let mut scheduler = scheduler();
    register_node(&mut scheduler);
    scheduler.create_run(run("restart")).unwrap();
    let old_lease = admit_and_start(&mut scheduler, "restart");
    let old_attempt = scheduler.run("restart").unwrap().attempt;
    let snapshot = scheduler.snapshot();

    let mut restored = agent_kernel_fleet::FleetScheduler::restore(snapshot).unwrap();
    let record = restored.run("restart").unwrap();
    assert_eq!(record.status, RunStatus::Queued);
    assert_eq!(record.error_code.as_deref(), Some("HOST_RESTART"));
    assert_eq!(record.node_id, None);
    assert_eq!(record.attempt, old_attempt + 1);
    assert_eq!(
        restored.complete(&old_lease, Some("late-after-restart".into())),
        Err(FleetError::StaleLease)
    );

    // The old registration is intentionally draining. Re-registering the
    // same node creates a fresh ownership epoch and dispatches the requeued run.
    register_node(&mut restored);
    restored.admit_pending();
    let current = restored.run("restart").unwrap().clone();
    assert_eq!(current.status, RunStatus::Admitted);
    let lease = RunLease {
        run_id: "restart".into(),
        node_id: current.node_id.unwrap(),
        epoch: current.lease_epoch,
        revision: current.spec.revision,
    };
    restored.start(&lease).unwrap();
    restored
        .complete(&lease, Some("after-restart".into()))
        .unwrap();
    assert_eq!(
        restored.run("restart").unwrap().result_ref.as_deref(),
        Some("after-restart")
    );
}

#[test]
fn snapshot_restore_rejects_corrupt_queue_state() {
    let mut scheduler = scheduler();
    register_node(&mut scheduler);
    scheduler.create_run(run("queued")).unwrap();
    let mut snapshot = scheduler.snapshot();
    snapshot.queue.push_back("missing".into());
    assert!(matches!(
        agent_kernel_fleet::FleetScheduler::restore(snapshot),
        Err(FleetError::InvalidSnapshot("queue points to missing run"))
    ));
}

#[test]
fn snapshot_json_round_trip_preserves_facts_and_fences_on_restore() {
    let mut scheduler = scheduler();
    register_node(&mut scheduler);
    scheduler.create_run(run("json-round-trip")).unwrap();
    let old = admit_and_start(&mut scheduler, "json-round-trip");
    let json = scheduler.snapshot_json().unwrap();
    assert!(json.contains("\"format_version\":1"));

    let mut restored = agent_kernel_fleet::FleetScheduler::restore_json(&json).unwrap();
    assert_eq!(
        restored.run("json-round-trip").unwrap().status,
        RunStatus::Queued
    );
    assert_eq!(
        restored.complete(&old, Some("late".into())),
        Err(FleetError::StaleLease)
    );
    assert!(matches!(
        agent_kernel_fleet::FleetScheduler::restore_json("{}"),
        Err(FleetError::InvalidSnapshot("invalid json"))
    ));
}

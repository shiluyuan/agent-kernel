use super::*;
use Action::*;
use Status::*;

fn chain() -> Vec<Step> {
    vec![
        Step::default(),
        Step {
            parents: vec![0],
            ..Step::default()
        },
    ]
}
fn saved(status: Status) -> Checkpoint {
    Checkpoint {
        revision: 7,
        cancelled: false,
        reason: None,
        rows: vec![Row {
            state: State {
                status,
                approval: Approval::None,
            },
            ..Row::default()
        }],
    }
}

#[test]
fn repeated_sources_only_expose_the_final_iteration_as_a_dependency() {
    let mut steps = chain();
    steps[0].repeat = Some(3);
    steps[1].condition = Some((0, Succeeded));
    let plan = Plan::compile(steps, Limits::default(), 0).unwrap();
    assert_eq!(plan.order(), &[0, 1, 2, 3]);
    assert_eq!(plan.origin(1), (0, 2));
    assert_eq!(plan.parents(1), &[(0, None)]);
    assert_eq!(plan.parents(3), &[(2, Some(Succeeded))]);

    let mut excessive = chain();
    excessive[0].repeat = Some(usize::MAX);
    assert!(Plan::compile(excessive, Limits::default(), 0).is_err());
    let mut costly = chain();
    costly[0].cost = Some(plan::MAX_REVISION);
    costly[1].cost = Some(1);
    assert!(Plan::compile(costly, Limits::default(), 0).is_err());
}

#[test]
fn only_a_committed_admission_can_launch_and_stale_acks_are_terminal() {
    for (expected, accepted) in [(0, false), (1, true), (0, true)] {
        let plan = Plan::compile(chain(), Limits::default(), 0).unwrap();
        let mut run = Execution::new(plan, None, 1, false, None).unwrap();
        assert_eq!(run.poll(0), Ok(Save { expected: 0 }));
        assert_eq!(run.revision(), 1);
        assert!(run.poll(0).is_err());
        assert!(run.complete(0, Succeeded).is_err());
        let result = run.acknowledge(expected, accepted);
        if accepted && expected == 0 {
            result.unwrap();
            assert_eq!(run.poll(0), Ok(Run(0)));
            assert_eq!(run.poll(0), Ok(Wait));
            run.complete(0, Succeeded).unwrap();
            assert!(run.complete(0, Failed).is_err());
            assert_eq!(run.poll(0), Ok(Save { expected: 1 }));
            continue;
        }
        assert!(result.is_err());
        assert!(run.acknowledge(0, true).is_err());
        assert_eq!(run.revision(), 0);
        assert!(run.poll(0).is_err());
    }
}

#[test]
fn a_restored_running_step_can_only_reconcile_after_persisting_uncertainty() {
    let plan = Plan::compile(vec![Step::default()], Limits::default(), 0).unwrap();
    let mut run = Execution::new(plan, Some(saved(Running)), 1, true, None).unwrap();
    assert_eq!(run.poll(0), Ok(Save { expected: 7 }));
    assert_eq!(run.states()[0].status, Unconfirmed);
    run.acknowledge(7, true).unwrap();
    assert_eq!(run.poll(0), Ok(Reconcile(0)));
    run.complete(0, Unconfirmed).unwrap();
    assert_eq!(run.poll(0), Ok(Done));
    assert_eq!(run.status(), Unconfirmed);
}

#[test]
fn extension_is_connected_and_charges_the_original_receipts() {
    let limits = Limits {
        steps: Some(2),
        cost: Some(1),
        deadline_ms: Some(15),
    };
    let mut steps = chain();
    for s in &mut steps {
        s.cost = Some(1);
    }
    let plan = Plan::compile(steps, limits, 1).unwrap();
    let mut run = Execution::new(plan, Some(saved(Succeeded)), 2, false, None).unwrap();
    assert_eq!(run.poll(1), Ok(Save { expected: 7 }));
    assert_eq!(run.reason(), Some(Stop::Cost));
    assert_eq!(run.states()[1].status, Cancelled);
    run.acknowledge(7, true).unwrap();
    assert_eq!(run.poll(1), Ok(Done));

    let limits = Limits {
        steps: Some(2),
        ..Limits::default()
    };
    let invalid = |s| Plan::compile(s, limits, 1).is_err();
    assert!(invalid(vec![Step::default(), Step::default()]));
    let mut steps = chain();
    steps[1].repeat = Some(1);
    assert!(invalid(steps));
    let plan = Plan::compile(chain(), limits, 1).unwrap();
    assert!(Execution::new(plan, Some(saved(Running)), 2, false, None).is_err());
}

#[test]
fn expiry_during_a_checkpoint_prevents_late_dispatch() {
    let limits = Limits {
        deadline_ms: Some(20),
        ..Limits::default()
    };
    let plan = Plan::compile(chain(), limits, 0).unwrap();
    let mut run = Execution::new(plan, None, 2, false, None).unwrap();
    assert_eq!(run.poll(19), Ok(Save { expected: 0 }));
    assert!(run.expire(20));
    assert_eq!(run.reason(), None);
    assert!(!run.cancelled());
    run.acknowledge(0, true).unwrap();
    assert_eq!(run.poll(20), Ok(Save { expected: 1 }));
    assert_eq!(run.reason(), Some(Stop::Deadline));
    assert!(run.states().iter().all(|s| s.status == Cancelled));
    run.acknowledge(1, true).unwrap();
    assert_eq!(run.poll(20), Ok(Done));
}

#[test]
fn receipts_arriving_during_cas_do_not_mutate_the_outstanding_checkpoint() {
    let steps = vec![Step::default(), Step::default(), Step::default()];
    let plan = Plan::compile(steps, Limits::default(), 0).unwrap();
    let mut run = Execution::new(plan, None, 2, false, None).unwrap();
    assert_eq!(run.poll(0), Ok(Save { expected: 0 }));
    run.acknowledge(0, true).unwrap();
    assert_eq!(run.poll(0), Ok(Run(0)));
    assert_eq!(run.poll(0), Ok(Run(1)));
    run.complete(0, Succeeded).unwrap();
    assert_eq!(run.poll(0), Ok(Save { expected: 1 }));
    let proposed = run.states().to_vec();
    run.complete(1, Failed).unwrap();
    assert_eq!(run.states(), proposed);
    run.acknowledge(1, true).unwrap();
    assert_eq!(run.poll(0), Ok(Run(2)));
    assert_eq!(run.poll(0), Ok(Save { expected: 2 }));
    assert_eq!(run.states()[1].status, Failed);
}

use super::*;
use Status::*;

fn after(index: usize, when: Option<Status>) -> Node {
    Node {
        dependencies: vec![(index, when)],
        ..Default::default()
    }
}

#[test]
fn iterative_sort_handles_maximum_reverse_depth_and_rejects_cycles() {
    let mut nodes: Vec<_> = (1..512).map(|i| after(i, None)).collect();
    nodes.push(Node::default());
    let g = Workflow::new(nodes, 512, 0).unwrap();
    assert!(g.order().iter().copied().eq((0..512).rev()));
    assert!(Workflow::new(vec![after(1, None), after(0, None)], 2, 0).is_err());
    assert!(Workflow::new(vec![after(0, Some(Unconfirmed))], 1, 0).is_err());
}

#[test]
fn interrupted_effect_cannot_route_until_reconciled() {
    let nodes = vec![
        Node::default(),
        after(0, Some(Succeeded)),
        after(0, Some(Failed)),
    ];
    let mut g = Workflow::new(nodes, 3, 0).unwrap();
    g.advance(false, 3, None);
    g.recover();
    g.advance(false, 3, None);
    assert_eq!(g.status(), Unconfirmed);
    assert_eq!(g.states()[1].status, Blocked);
    assert_eq!(g.states()[2].status, Blocked);
    g.settle(0, Failed).unwrap();
    assert!(g.settle(0, Succeeded).is_err());
    g.advance(false, 3, None);
    assert_eq!(g.states()[1].status, Skipped);
    assert_eq!(g.states()[2].status, Running);
}

#[test]
fn prior_gate_required_and_rejected_restore_is_atomic() {
    let mut g = Workflow::new(
        vec![Node {
            manual: true,
            ..Default::default()
        }],
        1,
        0,
    )
    .unwrap();
    assert_eq!(
        g.restore(
            vec![State {
                status: Running,
                approval: Approval::None
            }],
            false
        ),
        Err(Error::InvalidSnapshot)
    );
    assert_eq!(g.states()[0], State::default());
    g.advance(false, 1, Some((0, true)));
    assert!(g.can_decide(0));
    g.advance(false, 1, Some((0, true)));
    assert_eq!(
        g.states()[0],
        State {
            status: Running,
            approval: Approval::Approved
        }
    );
    assert!(!g.can_decide(0));
}

#[test]
fn full_width_cost_and_partial_budget_block_later_work() {
    let cost = 1_u64 << 46;
    let nodes = vec![
        Node {
            cost,
            ..Default::default()
        },
        Node {
            cost: 1,
            ..Default::default()
        },
        Node::default(),
    ];
    let mut g = Workflow::new(nodes, 3, cost).unwrap();
    assert_eq!(g.advance(false, 3, None), Some(Limit::Cost));
    assert_eq!(g.states()[0].status, Running);
    assert_eq!(g.states()[2].status, Pending);
    g.settle(0, Succeeded).unwrap();
    g.advance(true, 3, None);
    assert_eq!(g.status(), Cancelled);
}

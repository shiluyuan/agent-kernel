//! One instance per workflow. External IDs and values stay in the host.
use super::*;
use std::cell::RefCell;

const STATUSES: [Status; 8] = [
    Status::Pending,
    Status::Running,
    Status::Succeeded,
    Status::Failed,
    Status::Cancelled,
    Status::Unconfirmed,
    Status::Skipped,
    Status::Blocked,
];
const APPROVALS: [Approval; 4] = [
    Approval::None,
    Approval::Pending,
    Approval::Approved,
    Approval::Denied,
];

thread_local! {
    static INPUT: RefCell<Vec<Node>> = const { RefCell::new(Vec::new()) };
    static SNAPSHOT: RefCell<Vec<State>> = const { RefCell::new(Vec::new()) };
    static GRAPH: RefCell<Option<Workflow>> = const { RefCell::new(None) };
}

fn graph<T>(f: impl FnOnce(&mut Workflow) -> T) -> T {
    GRAPH.with_borrow_mut(|g| f(g.as_mut().expect("valid workflow")))
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_node(cost: f64, manual: bool) {
    INPUT.with_borrow_mut(|v| {
        v.push(Node {
            cost: cost as u64,
            manual,
            ..Default::default()
        })
    });
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_edge(parent: usize, when: usize) {
    INPUT.with_borrow_mut(|v| {
        v.last_mut()
            .expect("current node")
            .dependencies
            .push((parent, STATUSES.get(when).copied()))
    });
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_build(steps: f64, cost: f64) -> bool {
    let Ok(g) = Workflow::new(INPUT.take(), steps as u64, cost as u64) else {
        return false;
    };
    SNAPSHOT.set(g.states.clone());
    GRAPH.set(Some(g));
    true
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_order(pos: usize) -> usize {
    graph(|g| g.order[pos])
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_load(i: usize, status: usize, approval: usize) -> bool {
    let (Some(&status), Some(&approval)) = (STATUSES.get(status), APPROVALS.get(approval)) else {
        return false;
    };
    SNAPSHOT.with_borrow_mut(|s| s[i] = State { status, approval });
    true
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_restore(cancelled: bool) -> bool {
    graph(|g| g.restore(SNAPSHOT.take(), cancelled).is_ok())
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_decision(i: usize) -> bool {
    graph(|g| g.can_decide(i))
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_recover() {
    graph(|g| g.recover());
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_advance(cancelled: bool, free: usize, gate: i32, allow: bool) -> u8 {
    let decision = (gate >= 0).then_some((gate as usize, allow));
    match graph(|g| g.advance(cancelled, free, decision)) {
        None => 0,
        Some(Limit::Steps) => 1,
        Some(Limit::Cost) => 2,
    }
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_state(i: usize) -> u8 {
    graph(|g| g.states[i].status as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_approval(i: usize) -> u8 {
    graph(|g| g.states[i].approval as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_status() -> u8 {
    graph(|g| g.status() as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_settle(i: usize, status: usize) -> bool {
    let Some(&s) = STATUSES.get(status) else {
        return false;
    };
    graph(|g| g.settle(i, s).is_ok())
}

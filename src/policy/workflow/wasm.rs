//! Private numeric ABI. Keep one instance per workflow and no opaque IDs or
//! receipt strings in linear memory. The adapter supplies indices only.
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
const REASONS: [Option<Stop>; 4] = [
    None,
    Some(Stop::Steps),
    Some(Stop::Cost),
    Some(Stop::Deadline),
];

#[derive(Default)]
struct Adapter {
    steps: Vec<Step>,
    plan: Option<Plan>,
    rows: Vec<Row>,
    execution: Option<Execution>,
}

thread_local! {
    static ADAPTER: RefCell<Adapter> = RefCell::default();
}

fn plan<T>(f: impl FnOnce(&Plan) -> T) -> T {
    ADAPTER.with_borrow(|state| f(state.plan.as_ref().expect("compiled plan")))
}
fn execution<T>(f: impl FnOnce(&mut Execution) -> T) -> T {
    ADAPTER.with_borrow_mut(|state| f(state.execution.as_mut().expect("initialized execution")))
}

fn optional(v: f64) -> Option<u64> {
    (v >= 0.).then_some(v as u64)
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_node(cost: f64, manual: bool, repeat: f64, condition: usize, outcome: usize) {
    ADAPTER.with_borrow_mut(|state| {
        state.steps.push(Step {
            cost: optional(cost),
            manual,
            repeat: optional(repeat).map(|n| usize::try_from(n).unwrap_or(usize::MAX)),
            condition: STATUSES.get(outcome).map(|&s| (condition, s)),
            parents: vec![],
        })
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_edge(parent: usize) {
    ADAPTER.with_borrow_mut(|s| s.steps.last_mut().expect("step").parents.push(parent));
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_build(steps: f64, cost: f64, deadline: f64, prefix: usize) -> usize {
    ADAPTER.with_borrow_mut(|s| {
        let limits = Limits {
            steps: optional(steps),
            cost: optional(cost),
            deadline_ms: optional(deadline),
        };
        let Ok(plan) = Plan::compile(std::mem::take(&mut s.steps), limits, prefix) else {
            return 0;
        };
        let size = plan.order().len();
        s.rows = vec![Row::default(); if prefix > 0 { prefix } else { size }];
        s.plan = Some(plan);
        size
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_order(pos: usize) -> usize {
    plan(|p| p.order()[pos])
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_source(i: usize) -> usize {
    plan(|p| p.origin(i).0)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_iteration(i: usize) -> usize {
    plan(|p| p.origin(i).1)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_arity(i: usize) -> usize {
    plan(|p| p.parents(i).len())
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_parent(i: usize, slot: usize) -> usize {
    plan(|p| p.parents(i)[slot].0)
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_load(
    i: usize,
    status: usize,
    approval: usize,
    revision: f64,
    has_result: bool,
) -> bool {
    let (Some(&status), Some(&approval)) = (STATUSES.get(status), APPROVALS.get(approval)) else {
        return false;
    };
    ADAPTER.with_borrow_mut(|s| {
        let Some(row) = s.rows.get_mut(i) else {
            return false;
        };
        *row = Row {
            state: State { status, approval },
            decision_revision: optional(revision),
            has_result,
        };
        true
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_start(
    revision: f64,
    cancelled: bool,
    reason: usize,
    concurrency: usize,
    reconcile: bool,
    gate: i32,
    allow: bool,
) -> bool {
    ADAPTER.with_borrow_mut(|s| {
        let (Some(plan), Some(&reason)) = (s.plan.take(), REASONS.get(reason)) else {
            return false;
        };
        let rows = std::mem::take(&mut s.rows);
        let saved = optional(revision).map(|revision| Checkpoint {
            revision,
            cancelled,
            reason,
            rows,
        });
        let decision = (gate >= 0).then_some((gate as usize, allow));
        s.execution = Execution::new(plan, saved, concurrency, reconcile, decision).ok();
        s.execution.is_some()
    })
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_state(i: usize) -> u8 {
    execution(|e| e.states()[i].status as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_approval(i: usize) -> u8 {
    execution(|e| e.states()[i].approval as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_decision_revision(i: usize) -> f64 {
    execution(|e| e.decision_revision(i).unwrap_or(0) as f64)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_revision() -> f64 {
    execution(|e| e.revision() as f64)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_status() -> u8 {
    execution(|e| e.status() as u8)
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_cancelled() -> bool {
    execution(|e| e.cancelled())
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_reason() -> usize {
    execution(|e| REASONS.iter().position(|&r| r == e.reason()).unwrap())
}

#[unsafe(no_mangle)]
pub extern "C" fn wf_expire(now: f64) -> bool {
    execution(|e| e.expire(now as u64))
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_cancel() -> bool {
    execution(|e| e.cancel())
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_commit(expected: f64, saved: bool) -> bool {
    execution(|e| e.acknowledge(expected as u64, saved).is_ok())
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_settle(i: usize, status: usize) -> bool {
    STATUSES
        .get(status)
        .is_some_and(|&status| execution(|e| e.complete(i, status).is_ok()))
}
#[unsafe(no_mangle)]
pub extern "C" fn wf_advance(now: f64) -> i32 {
    execution(|e| match e.poll(now as u64) {
        Ok(Action::Run(i)) => i as i32,
        Ok(Action::Reconcile(i)) => 512 + i as i32,
        Ok(Action::Save { .. }) => -1,
        Ok(Action::Wait) => -2,
        Ok(Action::Done) => -3,
        Ok(Action::Abort) => -4,
        Err(_) => -5,
    })
}

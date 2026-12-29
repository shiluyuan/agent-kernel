//! Deterministic finite workflow compilation, scheduling and checkpoint recovery.
//! Adapters own only opaque identifiers, durable storage and callback handles.
#[path = "workflow/execution.rs"]
mod execution;
#[path = "workflow/plan.rs"]
mod plan;
pub use execution::{Action, Checkpoint, Execution, Row, Stop};
pub use plan::{Limits, Plan, Step};
use std::collections::HashSet;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
#[repr(u8)]
pub enum Status {
    #[default]
    Pending,
    Running,
    Succeeded,
    Failed,
    Cancelled,
    Unconfirmed,
    Skipped,
    Blocked,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
#[repr(u8)]
pub enum Approval {
    #[default]
    None,
    Pending,
    Approved,
    Denied,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct State {
    pub status: Status,
    pub approval: Approval,
}

#[derive(Default)]
pub struct Node {
    pub cost: u64,
    pub manual: bool,
    /// A condition can test one confirmed outcome on a direct dependency.
    pub dependencies: Vec<(usize, Option<Status>)>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    InvalidPlan,
    InvalidSnapshot,
    InvalidTransition,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limit {
    Steps,
    Cost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Route {
    Ready,
    Waiting,
    Blocked,
    Skipped,
}

pub struct Workflow {
    nodes: Vec<Node>,
    order: Vec<usize>,
    states: Vec<State>,
    remaining_steps: u64,
    remaining_cost: u64,
}

impl Workflow {
    /// Iterative post-order traversal preserves v1/v2 operation ordering, even
    /// for a 512-step reverse chain on a small Wasm stack.
    pub fn new(nodes: Vec<Node>, max_steps: u64, max_cost: u64) -> Result<Self, Error> {
        let n = nodes.len();
        if !(1..=512).contains(&n) {
            return Err(Error::InvalidPlan);
        }
        let mut edges = 0;
        for node in &nodes {
            edges += node.dependencies.len();
            let mut seen = HashSet::new();
            let mut conditional = false;
            if edges > 8192 {
                return Err(Error::InvalidPlan);
            }
            for &(i, when) in &node.dependencies {
                if i >= n || !seen.insert(i) {
                    return Err(Error::InvalidPlan);
                }
                if let Some(test) = when {
                    if conditional || !matches!(test, Status::Succeeded | Status::Failed) {
                        return Err(Error::InvalidPlan);
                    }
                    conditional = true;
                }
            }
        }
        let mut marks = vec![0; n];
        let mut order = Vec::with_capacity(n);
        let mut stack = Vec::new();
        for root in 0..n {
            if marks[root] != 0 {
                continue;
            }
            marks[root] = 1;
            stack.push((root, 0));
            while let Some((index, offset)) = stack.last_mut() {
                if let Some(&(parent, _)) = nodes[*index].dependencies.get(*offset) {
                    *offset += 1;
                    match marks[parent] {
                        1 => return Err(Error::InvalidPlan),
                        0 => {
                            marks[parent] = 1;
                            stack.push((parent, 0));
                        }
                        _ => {}
                    }
                } else {
                    marks[*index] = 2;
                    order.push(*index);
                    stack.pop();
                }
            }
        }
        Ok(Self {
            nodes,
            order,
            states: vec![State::default(); n],
            remaining_steps: max_steps,
            remaining_cost: max_cost,
        })
    }

    pub fn order(&self) -> &[usize] {
        &self.order
    }
    pub fn states(&self) -> &[State] {
        &self.states
    }

    fn route(&self, index: usize) -> Route {
        use Status::*;
        let mut path = Route::Ready;
        for &(parent, expected) in &self.nodes[index].dependencies {
            let status = self.states[parent].status;
            match (status, expected) {
                (Skipped, _) => return Route::Skipped,
                (Succeeded | Failed, Some(wanted)) => {
                    if status != wanted {
                        return Route::Skipped;
                    }
                }
                (Pending | Running, _) => {
                    if path == Route::Ready {
                        path = Route::Waiting;
                    }
                }
                (Succeeded, _) => {}
                _ => path = Route::Blocked,
            }
        }
        path
    }

    fn available(&self, index: usize) -> Result<(), Limit> {
        if self.remaining_steps == 0 {
            return Err(Limit::Steps);
        }
        if self.remaining_cost < self.nodes[index].cost {
            return Err(Limit::Cost);
        }
        Ok(())
    }

    fn charge(&mut self, index: usize) -> Result<(), Limit> {
        self.available(index)?;
        self.remaining_cost -= self.nodes[index].cost;
        self.remaining_steps -= 1;
        Ok(())
    }

    /// Validate a complete snapshot before committing any state. Receipt IDs,
    /// revisions and plan hashes are validated by the store-facing adapter.
    pub fn restore(&mut self, states: Vec<State>, cancelled: bool) -> Result<(), Error> {
        if states.len() != self.nodes.len() || self.states.iter().any(|s| *s != State::default()) {
            return Err(Error::InvalidSnapshot);
        }
        let old = std::mem::replace(&mut self.states, states);
        let budget = (self.remaining_steps, self.remaining_cost);
        for pos in 0..self.order.len() {
            let i = self.order[pos];
            let State { status, approval } = self.states[i];
            let stopped = status == Status::Cancelled && cancelled;
            let path = self.route(i);
            let valid = match status {
                Status::Pending => !cancelled && matches!(path, Route::Ready | Route::Waiting),
                Status::Blocked => !cancelled && path == Route::Blocked,
                Status::Skipped => path == Route::Skipped,
                _ => stopped || path == Route::Ready,
            };
            let gate = self.nodes[i].manual && path == Route::Ready;
            let authorized = match approval {
                Approval::None => !gate || stopped,
                Approval::Pending => gate && status == Status::Pending,
                Approval::Approved => gate && status != Status::Pending,
                Approval::Denied => gate && status == Status::Cancelled,
            };
            // Charge unresolved receipts too. An externally cancelled plan can
            // only reconcile its receipts, never dispatch new operations.
            let charged =
                matches!(
                    status,
                    Status::Running | Status::Succeeded | Status::Failed | Status::Unconfirmed
                ) || status == Status::Cancelled && !cancelled && approval != Approval::Denied;
            if !valid || !authorized || (charged && self.charge(i).is_err()) {
                self.states = old;
                (self.remaining_steps, self.remaining_cost) = budget;
                return Err(Error::InvalidSnapshot);
            }
        }
        Ok(())
    }

    pub fn can_decide(&self, index: usize) -> bool {
        self.states
            .get(index)
            .is_some_and(|s| s.approval == Approval::Pending)
            && !self.states.iter().enumerate().any(|(i, s)| {
                s.status == Status::Running
                    || (s.status == Status::Pending
                        && s.approval == Approval::None
                        && self.route(i) == Route::Ready)
            })
    }

    /// Missing completion is ambiguous. Only explicit reconciliation may
    /// resolve an interrupted operation, never ordinary re-admission.
    pub fn recover(&mut self) {
        for state in &mut self.states {
            if state.status == Status::Running {
                state.status = Status::Unconfirmed;
            }
        }
    }

    /// Run in topological order. The host supplies capacity left after live
    /// operations and reconciliation. Newly Running nodes are proposals until
    /// the host has atomically saved this revision.
    pub fn advance(
        &mut self,
        cancelled: bool,
        mut capacity: usize,
        decision: Option<(usize, bool)>,
    ) -> Option<Limit> {
        use Status::*;
        // A decision cannot authorize a node that only becomes ready during
        // this advance. Its pending approval must already be in the snapshot.
        let decision = decision.filter(|&(i, _)| self.can_decide(i));
        let mut exhausted = None;
        for pos in 0..self.order.len() {
            let i = self.order[pos];
            if !matches!(self.states[i].status, Pending | Blocked) {
                continue;
            }
            let path = self.route(i);
            let next = match path {
                _ if cancelled => Cancelled,
                Route::Skipped => Skipped,
                Route::Blocked => Blocked,
                _ => Pending,
            };
            if self.states[i].status != next {
                self.states[i] = State {
                    status: next,
                    approval: Approval::None,
                };
            }
            if cancelled || path != Route::Ready {
                continue;
            }
            let manual = self.nodes[i].manual;
            if manual {
                self.states[i].approval = Approval::Pending;
            }
            if capacity == 0 || exhausted.is_some() {
                continue;
            }
            if manual && decision == Some((i, false)) {
                self.states[i] = State {
                    status: Cancelled,
                    approval: Approval::Denied,
                };
                continue;
            }
            // An expensive eligible node fences later cheaper work, even when
            // the node is waiting for a manual decision.
            if let Err(limit) = self.available(i) {
                exhausted = Some(limit);
                continue;
            }
            if manual && decision != Some((i, true)) {
                continue;
            }
            self.charge(i).expect("checked budget");
            self.states[i] = State {
                status: Running,
                approval: if manual {
                    Approval::Approved
                } else {
                    Approval::None
                },
            };
            capacity -= 1;
        }
        exhausted
    }

    pub fn settle(&mut self, index: usize, result: Status) -> Result<(), Error> {
        use Status::*;
        let state = self.states.get_mut(index).ok_or(Error::InvalidTransition)?;
        if !matches!(state.status, Running | Unconfirmed)
            || !matches!(result, Succeeded | Failed | Cancelled | Unconfirmed)
        {
            return Err(Error::InvalidTransition);
        }
        state.status = result;
        Ok(())
    }

    pub fn status(&self) -> Status {
        use Status::*;
        for status in [Running, Unconfirmed, Failed, Cancelled] {
            if self
                .states
                .iter()
                .any(|s| s.status == status || status == Running && s.status == Pending)
            {
                return status;
            }
        }
        Succeeded
    }
}

#[cfg(test)]
#[path = "workflow/tests.rs"]
mod tests;
#[cfg(target_arch = "wasm32")]
#[path = "workflow/wasm.rs"]
mod wasm;

#[cfg(test)]
#[path = "workflow/execution_tests.rs"]
mod execution_tests;

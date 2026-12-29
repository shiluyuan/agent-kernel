//! One writer. A host polls for the next I/O action and answers a save with
//! its actual CAS result. No user callback or clock read occurs in the core.
use super::{Approval, Error, Plan, State, Status, Workflow, plan::MAX_REVISION};
use std::collections::VecDeque;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stop {
    Steps,
    Cost,
    Deadline,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Save { expected: u64 },
    Run(usize),
    Reconcile(usize),
    Abort,
    Wait,
    Done,
}

#[derive(Clone, Copy, Default)]
pub struct Row {
    pub state: State,
    pub decision_revision: Option<u64>,
    pub has_result: bool,
}

pub struct Checkpoint {
    pub revision: u64,
    pub cancelled: bool,
    pub reason: Option<Stop>,
    /// Indexed by expanded node, not by display order.
    pub rows: Vec<Row>,
}

pub struct Execution {
    graph: Workflow,
    revision: u64,
    cancelled: bool,
    reason: Option<Stop>,
    decision: Option<(usize, bool)>,
    decisions: Vec<Option<u64>>,
    deadline: Option<u64>,
    concurrency: usize,
    active: Vec<bool>,
    admitted: VecDeque<usize>,
    queries: VecDeque<usize>,
    receipts: Vec<(usize, Status)>,
    recovering: bool,
    saving: bool,
    stopping: bool,
    finished: bool,
}

impl Execution {
    pub fn new(
        mut plan: Plan,
        checkpoint: Option<Checkpoint>,
        concurrency: usize,
        reconcile: bool,
        decision: Option<(usize, bool)>,
    ) -> Result<Self, Error> {
        use Approval::{Approved, Denied};
        let size = plan.order().len();
        if !(1..=64).contains(&concurrency) {
            return Err(Error::InvalidPlan);
        }
        let mut decisions = vec![None; size];
        let (mut revision, mut cancelled, mut reason) = (0, false, None);
        let invalid = Error::InvalidSnapshot;
        if let Some(saved) = checkpoint {
            revision = saved.revision;
            cancelled = saved.cancelled;
            reason = saved.reason;
            if !(1..=MAX_REVISION).contains(&revision)
                || reason.is_some_and(|why| {
                    !cancelled
                        || match why {
                            Stop::Steps => plan.limits.steps.is_none(),
                            Stop::Cost => plan.limits.cost.is_none(),
                            Stop::Deadline => plan.limits.deadline_ms.is_none(),
                        }
                })
            {
                return Err(invalid);
            }
            if plan.prefix > 0
                && (cancelled
                    || reconcile
                    || decision.is_some()
                    || saved.rows.len() != plan.prefix
                    || saved
                        .rows
                        .iter()
                        .any(|r| r.state.status != Status::Succeeded))
            {
                return Err(invalid);
            }
            let needed = if plan.prefix > 0 { plan.prefix } else { size };
            if saved.rows.len() != needed {
                return Err(invalid);
            }
            let mut rows = vec![State::default(); size];
            for (i, row) in saved.rows.into_iter().enumerate() {
                if (row.has_result && row.state.status != Status::Succeeded)
                    || matches!(row.state.approval, Approved | Denied)
                        != row.decision_revision.is_some()
                    || row
                        .decision_revision
                        .is_some_and(|v| v == 0 || v >= revision)
                {
                    return Err(invalid);
                }
                decisions[i] = row.decision_revision;
                rows[i] = row.state;
            }
            plan.graph.restore(rows, cancelled)?;
        } else if plan.prefix > 0 {
            return Err(invalid);
        }
        if decision.is_some_and(|(i, _)| !plan.graph.can_decide(i)) {
            return Err(invalid);
        }
        let queries = plan
            .order()
            .iter()
            .copied()
            .filter(|&i| {
                reconcile
                    && matches!(
                        plan.graph.states[i].status,
                        Status::Running | Status::Unconfirmed
                    )
            })
            .collect();
        Ok(Self {
            graph: plan.graph,
            revision,
            cancelled,
            reason,
            decision,
            decisions,
            deadline: plan.limits.deadline_ms,
            concurrency,
            active: vec![false; size],
            admitted: VecDeque::new(),
            queries,
            receipts: vec![],
            recovering: true,
            saving: false,
            stopping: false,
            finished: false,
        })
    }

    pub fn states(&self) -> &[State] {
        self.graph.states()
    }
    pub fn status(&self) -> Status {
        self.graph.status()
    }
    pub fn revision(&self) -> u64 {
        self.revision + u64::from(self.saving)
    }
    pub fn decision_revision(&self, index: usize) -> Option<u64> {
        self.decisions[index]
    }
    pub fn cancelled(&self) -> bool {
        self.cancelled
    }
    pub fn reason(&self) -> Option<Stop> {
        // Expiry may be reported while a prior checkpoint is still saving.
        // Publish the stop reason only with the corresponding cancellation.
        if self.cancelled { self.reason } else { None }
    }

    fn stop(&mut self, reason: Option<Stop>) -> bool {
        if self.finished
            || self.stopping
            || (self.queries.is_empty()
                && !self.active.contains(&true)
                && !self
                    .graph
                    .states
                    .iter()
                    .any(|s| matches!(s.status, Status::Running | Status::Pending)))
        {
            return false;
        }
        self.stopping = true;
        if self.reason.is_none() {
            self.reason = reason;
        }
        true
    }

    /// The caller must abort live callbacks on true. A pending CAS is never
    /// withdrawn; any admitted but undispatched work will be cancelled.
    pub fn expire(&mut self, now_ms: u64) -> bool {
        !self.cancelled
            && self.deadline.is_some_and(|end| now_ms >= end)
            && self.stop(Some(Stop::Deadline))
    }

    pub fn cancel(&mut self) -> bool {
        self.stop(None)
    }

    pub fn acknowledge(&mut self, expected: u64, saved: bool) -> Result<(), Error> {
        if self.finished || !self.saving || self.revision != expected || !saved {
            self.saving = false;
            self.finished = true;
            return Err(Error::InvalidTransition);
        }
        self.revision += 1;
        self.saving = false;
        Ok(())
    }

    /// Results may arrive during another batch's save. Buffer them until the
    /// next proposal. They cannot change the identity of a pending checkpoint.
    pub fn complete(&mut self, i: usize, result: Status) -> Result<(), Error> {
        if self.finished
            || self.active.get(i) != Some(&true)
            || !matches!(
                result,
                Status::Succeeded | Status::Failed | Status::Cancelled | Status::Unconfirmed
            )
        {
            return Err(Error::InvalidTransition);
        }
        self.active[i] = false;
        self.receipts.push((i, result));
        Ok(())
    }

    fn launch(&mut self, index: usize, query: bool) -> Action {
        self.active[index] = true;
        if query {
            Action::Reconcile(index)
        } else {
            Action::Run(index)
        }
    }

    /// Ask again after every action, including between synchronous callbacks.
    /// While a CAS is outstanding the only valid continuation is acknowledge.
    pub fn poll(&mut self, now_ms: u64) -> Result<Action, Error> {
        use Status::*;
        if self.saving || self.finished {
            return Err(Error::InvalidTransition);
        }
        if self.expire(now_ms) {
            return Ok(Action::Abort);
        }
        if !self.stopping
            && let Some(i) = self.admitted.pop_front()
        {
            return Ok(self.launch(i, false));
        }
        let mut dirty = self.stopping && !self.cancelled;
        self.cancelled |= self.stopping;
        for i in self.admitted.drain(..) {
            self.graph.settle(i, Cancelled)?;
            dirty = true;
        }
        if self.recovering {
            self.recovering = false;
            dirty |= self.graph.states.iter().any(|s| s.status == Running);
            self.graph.recover();
        }
        for (i, status) in self.receipts.drain(..) {
            dirty |= self.graph.states[i].status != status;
            self.graph.settle(i, status)?;
        }
        let active = self.active.iter().filter(|&&v| v).count();
        let previous = self.graph.states.clone();
        let exhausted =
            self.graph
                .advance(self.cancelled, self.concurrency - active, self.decision);
        for &i in self.graph.order() {
            let next = self.graph.states[i];
            if next == previous[i] {
                continue;
            }
            dirty = true;
            if next.status == Running {
                self.admitted.push_back(i);
            }
            if matches!(next.approval, Approval::Approved | Approval::Denied) {
                self.decisions[i] = Some(self.revision);
            }
        }
        if let Some(limit) = exhausted
            && self.queries.is_empty()
            && active == 0
            && self.admitted.is_empty()
        {
            self.stop(Some(match limit {
                super::Limit::Steps => Stop::Steps,
                super::Limit::Cost => Stop::Cost,
            }));
            self.cancelled = true;
            self.graph.advance(true, 0, None);
            dirty = true;
        }
        if dirty {
            if self.revision == MAX_REVISION {
                self.finished = true;
                return Err(Error::InvalidTransition);
            }
            self.saving = true;
            return Ok(Action::Save {
                expected: self.revision,
            });
        }
        if !self.stopping
            && active < self.concurrency
            && let Some(i) = self.queries.pop_front()
        {
            return Ok(self.launch(i, true));
        }
        if active > 0 {
            return Ok(Action::Wait);
        }
        self.finished = true;
        Ok(Action::Done)
    }
}

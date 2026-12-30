//! Native workflow runtime.
//!
//! Adapters own identifiers, callback futures and the durable compare-and-swap
//! implementation. The state machine itself is available here without Wasm or
//! Node.js. A native host can therefore keep the same scheduling, recovery and
//! cancellation semantics while supplying only its own I/O boundary.

pub use crate::policy::workflow::{
    Action, Approval, Checkpoint, Error, Execution, Limits, Plan, Row, State, Status, Step, Stop,
};

/// Explicitly prefixed aliases for Hosts that expose several policy domains
/// from one module. The short names above remain the canonical Rust API.
pub type WorkflowApproval = Approval;
pub type WorkflowCheckpoint = Checkpoint;
pub type WorkflowError = Error;
pub type WorkflowLimits = Limits;
pub type WorkflowStatus = Status;
pub type WorkflowStep = Step;

/// A transition requested from the native host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkflowAction {
    /// Start a newly admitted operation at the expanded row index.
    Run(usize),
    /// Query the receipt of an operation that was running at recovery time.
    Reconcile(usize),
    /// Persist the proposed state using this revision, then call
    /// [`WorkflowEngine::acknowledge`].
    Save { expected_revision: u64 },
    /// No work is ready.  The host may wait for a callback or cancellation.
    Wait,
    /// All rows have reached a terminal state.
    Done,
    /// Cancellation or deadline expiry requires the host to abort callbacks.
    Abort,
}

impl From<Action> for WorkflowAction {
    fn from(action: Action) -> Self {
        match action {
            Action::Run(index) => Self::Run(index),
            Action::Reconcile(index) => Self::Reconcile(index),
            Action::Save { expected } => Self::Save {
                expected_revision: expected,
            },
            Action::Wait => Self::Wait,
            Action::Done => Self::Done,
            Action::Abort => Self::Abort,
        }
    }
}

/// A copy of the public state that a native durable writer can serialize.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkflowSnapshot {
    pub revision: u64,
    pub cancelled: bool,
    pub reason: Option<Stop>,
    pub status: Status,
    pub rows: Vec<WorkflowRow>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkflowRow {
    pub status: Status,
    pub approval: Approval,
    pub decision_revision: Option<u64>,
}

/// The complete workflow scheduler.  It has no runtime, filesystem, clock or
/// Node.js dependency.  Callers provide the current clock to [`poll`], report
/// callback results with [`complete`], and commit snapshots with
/// [`acknowledge`].
pub struct WorkflowEngine {
    execution: Execution,
}

impl WorkflowEngine {
    /// Compile a bounded graph and restore an optional durable checkpoint.
    /// `prefix` is the number of successful rows retained by a dynamic
    /// extension.  Opaque step IDs and result references remain outside this
    /// generic state machine.
    pub fn new(
        steps: Vec<Step>,
        limits: Limits,
        prefix: usize,
        checkpoint: Option<Checkpoint>,
        concurrency: usize,
        reconcile: bool,
        decision: Option<(usize, bool)>,
    ) -> Result<Self, Error> {
        let plan = Plan::compile(steps, limits, prefix)?;
        Ok(Self {
            execution: Execution::new(plan, checkpoint, concurrency, reconcile, decision)?,
        })
    }

    pub fn snapshot(&self) -> WorkflowSnapshot {
        WorkflowSnapshot {
            revision: self.execution.revision(),
            cancelled: self.execution.cancelled(),
            reason: self.execution.reason(),
            status: self.execution.status(),
            rows: self
                .execution
                .states()
                .iter()
                .enumerate()
                .map(|(index, state)| WorkflowRow {
                    status: state.status,
                    approval: state.approval,
                    decision_revision: self.execution.decision_revision(index),
                })
                .collect(),
        }
    }

    /// Build the durable checkpoint proposed by the current state machine.
    ///
    /// The checkpoint is suitable for an atomic compare-and-swap write when
    /// [`poll`](Self::poll) returned [`WorkflowAction::Save`]. The native host
    /// may set `has_result` on a row after it stores an opaque result reference.
    /// Result references and their serialization remain outside the generic
    /// scheduler.
    pub fn checkpoint(&self) -> Checkpoint {
        Checkpoint {
            revision: self.execution.revision(),
            cancelled: self.execution.cancelled(),
            reason: self.execution.reason(),
            rows: self
                .execution
                .states()
                .iter()
                .enumerate()
                .map(|(index, state)| Row {
                    state: *state,
                    decision_revision: self.execution.decision_revision(index),
                    has_result: false,
                })
                .collect(),
        }
    }

    /// The current terminal or in-progress status.
    pub fn status(&self) -> Status {
        self.execution.status()
    }

    /// The last committed revision. During a pending save this includes the
    /// proposed revision, matching [`WorkflowSnapshot::revision`].
    pub fn revision(&self) -> u64 {
        self.execution.revision()
    }

    pub fn poll(&mut self, now_ms: u64) -> Result<WorkflowAction, Error> {
        self.execution.poll(now_ms).map(Into::into)
    }

    /// Confirm the compare-and-swap result for the most recent Save action.
    pub fn acknowledge(&mut self, expected_revision: u64, saved: bool) -> Result<(), Error> {
        self.execution.acknowledge(expected_revision, saved)
    }

    pub fn complete(&mut self, index: usize, status: Status) -> Result<(), Error> {
        self.execution.complete(index, status)
    }

    pub fn cancel(&mut self) -> bool {
        self.execution.cancel()
    }

    pub fn expire(&mut self, now_ms: u64) -> bool {
        self.execution.expire(now_ms)
    }

    pub fn states(&self) -> &[State] {
        self.execution.states()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn linear() -> Vec<Step> {
        vec![
            Step {
                cost: Some(1),
                ..Step::default()
            },
            Step {
                parents: vec![0],
                cost: Some(1),
                ..Step::default()
            },
        ]
    }

    fn save(engine: &mut WorkflowEngine, now: u64) {
        let WorkflowAction::Save { expected_revision } = engine.poll(now).unwrap() else {
            panic!("expected save");
        };
        engine.acknowledge(expected_revision, true).unwrap();
    }

    #[test]
    fn native_engine_runs_and_persists_a_linear_graph() {
        let mut engine =
            WorkflowEngine::new(linear(), Limits::default(), 0, None, 2, false, None).unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.checkpoint().revision, 1);
        assert_eq!(engine.checkpoint().rows.len(), 2);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Run(0));
        engine.complete(0, Status::Succeeded).unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Run(1));
        engine.complete(1, Status::Succeeded).unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Done);
        assert_eq!(engine.snapshot().status, Status::Succeeded);
        assert_eq!(engine.snapshot().revision, 3);
    }

    #[test]
    fn native_checkpoint_restores_unconfirmed_receipts_for_reconciliation() {
        let mut engine = WorkflowEngine::new(
            vec![Step::default()],
            Limits::default(),
            0,
            None,
            1,
            false,
            None,
        )
        .unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Run(0));

        let checkpoint = engine.checkpoint();
        let mut recovered = WorkflowEngine::new(
            vec![Step::default()],
            Limits::default(),
            0,
            Some(checkpoint),
            1,
            true,
            None,
        )
        .unwrap();
        assert_eq!(
            recovered.poll(0).unwrap(),
            WorkflowAction::Save {
                expected_revision: 1
            }
        );
        recovered.acknowledge(1, true).unwrap();
        assert_eq!(recovered.poll(0).unwrap(), WorkflowAction::Reconcile(0));
        recovered.complete(0, Status::Succeeded).unwrap();
        save(&mut recovered, 0);
        assert_eq!(recovered.poll(0).unwrap(), WorkflowAction::Done);
        assert_eq!(recovered.status(), Status::Succeeded);
    }

    #[test]
    fn native_engine_cancel_aborts_and_marks_unstarted_rows() {
        let mut engine =
            WorkflowEngine::new(linear(), Limits::default(), 0, None, 1, false, None).unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Run(0));
        assert!(engine.cancel());
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Wait);
        engine.complete(0, Status::Cancelled).unwrap();
        save(&mut engine, 0);
        assert_eq!(engine.poll(0).unwrap(), WorkflowAction::Done);
        assert!(engine.snapshot().cancelled);
        assert_eq!(engine.snapshot().rows[1].status, Status::Cancelled);
    }
}

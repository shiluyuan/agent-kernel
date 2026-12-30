//! Rust-owned workflow service facade.
//!
//! [`agent_kernel::workflow::WorkflowEngine`] deliberately has a small
//! callback-free API.  This module adds the lifecycle that a process host or
//! a thin language binding needs while keeping the state machine in Rust.  A
//! caller supplies durable CAS results and provider completions through
//! `commit` and `complete`.  It never needs to rebuild a plan or interpret a
//! checkpoint in JavaScript.

use agent_kernel::workflow::{Checkpoint, Limits, Status, Step, WorkflowEngine};
use anyhow::{Result, anyhow, ensure};
use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Mutex};

/// The next side effect requested by a workflow.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum WorkflowTransition {
    Run { index: usize },
    Reconcile { index: usize },
    Save { expected_revision: u64 },
    Wait,
    Done,
    Abort,
}

impl From<agent_kernel::workflow::WorkflowAction> for WorkflowTransition {
    fn from(action: agent_kernel::workflow::WorkflowAction) -> Self {
        match action {
            agent_kernel::workflow::WorkflowAction::Run(index) => Self::Run { index },
            agent_kernel::workflow::WorkflowAction::Reconcile(index) => Self::Reconcile { index },
            agent_kernel::workflow::WorkflowAction::Save { expected_revision } => {
                Self::Save { expected_revision }
            }
            agent_kernel::workflow::WorkflowAction::Wait => Self::Wait,
            agent_kernel::workflow::WorkflowAction::Done => Self::Done,
            agent_kernel::workflow::WorkflowAction::Abort => Self::Abort,
        }
    }
}

/// A single in-memory owner for workflow engines.  Durable state is handed to
/// the caller as a checkpoint when `Save` is returned.  That keeps one writer
/// responsible for the database while Rust remains the only state-machine
/// implementation.
pub struct WorkflowService {
    engines: Mutex<HashMap<String, WorkflowEngine>>,
}

impl Default for WorkflowService {
    fn default() -> Self {
        Self {
            engines: Mutex::new(HashMap::new()),
        }
    }
}

impl WorkflowService {
    pub fn new() -> Self {
        Self::default()
    }

    /// Start a fixed workflow at revision zero.
    pub fn start(
        &self,
        id: impl Into<String>,
        steps: Vec<Step>,
        limits: Limits,
        concurrency: usize,
    ) -> Result<WorkflowSnapshot> {
        self.start_with_options(id, steps, limits, 0, concurrency, None)
    }

    /// Start a workflow with the same extension and approval options exposed
    /// by the native engine.
    pub fn start_with_options(
        &self,
        id: impl Into<String>,
        steps: Vec<Step>,
        limits: Limits,
        prefix: usize,
        concurrency: usize,
        decision: Option<(usize, bool)>,
    ) -> Result<WorkflowSnapshot> {
        let engine = WorkflowEngine::new(steps, limits, prefix, None, concurrency, false, decision)
            .map_err(|error| anyhow!("WORKFLOW_INIT: {error:?}"))?;
        self.insert(id.into(), engine)
    }

    /// Resume a persisted checkpoint.  Resumed executions reconcile any
    /// previously running operation before admitting new work.
    pub fn resume(
        &self,
        id: impl Into<String>,
        steps: Vec<Step>,
        limits: Limits,
        checkpoint: Checkpoint,
        concurrency: usize,
    ) -> Result<WorkflowSnapshot> {
        self.resume_with_options(id, steps, limits, 0, checkpoint, concurrency, true, None)
    }

    #[allow(clippy::too_many_arguments)]
    pub fn resume_with_options(
        &self,
        id: impl Into<String>,
        steps: Vec<Step>,
        limits: Limits,
        prefix: usize,
        checkpoint: Checkpoint,
        concurrency: usize,
        reconcile: bool,
        decision: Option<(usize, bool)>,
    ) -> Result<WorkflowSnapshot> {
        let engine = WorkflowEngine::new(
            steps,
            limits,
            prefix,
            Some(checkpoint),
            concurrency,
            reconcile,
            decision,
        )
        .map_err(|error| anyhow!("WORKFLOW_INIT: {error:?}"))?;
        self.insert(id.into(), engine)
    }

    /// Ask the engine for its next durable or provider action.
    pub fn advance(&self, id: &str, now_ms: u64) -> Result<WorkflowTransition> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        let engine = engines
            .get_mut(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?;
        engine
            .poll(now_ms)
            .map(Into::into)
            .map_err(|error| anyhow!("WORKFLOW_ADVANCE: {error:?}"))
    }

    /// Confirm the durable compare-and-swap result for a Save transition.
    pub fn commit(
        &self,
        id: &str,
        expected_revision: u64,
        saved: bool,
    ) -> Result<WorkflowSnapshot> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        let engine = engines
            .get_mut(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?;
        engine
            .acknowledge(expected_revision, saved)
            .map_err(|error| anyhow!("WORKFLOW_COMMIT: {error:?}"))?;
        Ok(engine.snapshot())
    }

    /// Report a provider completion.  The host persists the returned
    /// checkpoint when the next `advance` yields Save.
    pub fn complete(&self, id: &str, index: usize, status: Status) -> Result<WorkflowSnapshot> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        let engine = engines
            .get_mut(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?;
        engine
            .complete(index, status)
            .map_err(|error| anyhow!("WORKFLOW_COMPLETE: {error:?}"))?;
        Ok(engine.snapshot())
    }

    pub fn cancel(&self, id: &str) -> Result<WorkflowSnapshot> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        let engine = engines
            .get_mut(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?;
        engine.cancel();
        Ok(engine.snapshot())
    }

    pub fn expire(&self, id: &str, now_ms: u64) -> Result<WorkflowSnapshot> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        let engine = engines
            .get_mut(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?;
        engine.expire(now_ms);
        Ok(engine.snapshot())
    }

    pub fn snapshot(&self, id: &str) -> Result<WorkflowSnapshot> {
        let engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        Ok(engines
            .get(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?
            .snapshot())
    }

    pub fn checkpoint(&self, id: &str) -> Result<Checkpoint> {
        let engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        Ok(engines
            .get(id)
            .ok_or_else(|| anyhow!("WORKFLOW_NOT_FOUND"))?
            .checkpoint())
    }

    pub fn remove(&self, id: &str) -> Result<bool> {
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        Ok(engines.remove(id).is_some())
    }

    fn insert(&self, id: String, engine: WorkflowEngine) -> Result<WorkflowSnapshot> {
        ensure!(
            !id.trim().is_empty() && id.len() <= 256,
            "WORKFLOW_ID_INVALID"
        );
        let mut engines = self
            .engines
            .lock()
            .map_err(|_| anyhow!("WORKFLOW_POISONED"))?;
        ensure!(!engines.contains_key(&id), "WORKFLOW_EXISTS");
        let snapshot = engine.snapshot();
        engines.insert(id, engine);
        Ok(snapshot)
    }
}

pub use agent_kernel::workflow::{WorkflowApproval, WorkflowRow, WorkflowSnapshot};

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kernel::workflow::{Status, WorkflowAction};

    fn steps() -> Vec<Step> {
        vec![
            Step::default(),
            Step {
                parents: vec![0],
                ..Step::default()
            },
        ]
    }

    #[test]
    fn service_runs_and_commits_a_workflow() -> Result<()> {
        let service = WorkflowService::new();
        let first = service.start("run-1", steps(), Limits::default(), 1)?;
        assert_eq!(first.revision, 0);
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Save {
                expected_revision: 0
            }
        );
        service.commit("run-1", 0, true)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Run { index: 0 }
        );
        service.complete("run-1", 0, Status::Succeeded)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Save {
                expected_revision: 1
            }
        );
        service.commit("run-1", 1, true)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Run { index: 1 }
        );
        Ok(())
    }

    #[test]
    fn service_resumes_and_reconciles_running_work() -> Result<()> {
        let service = WorkflowService::new();
        service.start("run-1", vec![Step::default()], Limits::default(), 1)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Save {
                expected_revision: 0
            }
        );
        service.commit("run-1", 0, true)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Run { index: 0 }
        );
        let checkpoint = service.checkpoint("run-1")?;
        service.remove("run-1")?;
        service.resume(
            "run-1",
            vec![Step::default()],
            Limits::default(),
            checkpoint,
            1,
        )?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Save {
                expected_revision: 1
            }
        );
        service.commit("run-1", 1, true)?;
        assert_eq!(
            service.advance("run-1", 0)?,
            WorkflowTransition::Reconcile { index: 0 }
        );
        service.complete("run-1", 0, Status::Succeeded)?;
        Ok(())
    }

    #[test]
    fn service_rejects_duplicate_and_unknown_ids() -> Result<()> {
        let service = WorkflowService::new();
        service.start("run-1", vec![Step::default()], Limits::default(), 1)?;
        assert!(
            service
                .start("run-1", vec![Step::default()], Limits::default(), 1)
                .is_err()
        );
        assert!(service.advance("missing", 0).is_err());
        assert!(!service.remove("missing")?);
        Ok(())
    }

    #[test]
    fn transition_mapping_keeps_terminal_actions() {
        assert_eq!(
            WorkflowTransition::from(WorkflowAction::Done),
            WorkflowTransition::Done
        );
        assert_eq!(
            WorkflowTransition::from(WorkflowAction::Abort),
            WorkflowTransition::Abort
        );
    }
}

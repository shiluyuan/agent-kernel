//! The native, no-Node orchestration contract.
//!
//! This module deliberately contains no JavaScript or Wasm bridge.  It joins
//! the four generic responsibilities that a product Host needs: runtime
//! admission, queue decisions, workflow execution and durable storage.  A
//! caller still owns provider SDKs and process I/O, but those adapters can use
//! this contract without re-implementing a state machine in JavaScript.

use crate::{
    store::SqliteStore,
    turn::{Claim, Lease},
};
use agent_kernel::{
    decisions::{
        inbox,
        manager::{Lease as RuntimeLease, Manager, Route},
    },
    workflow::{Checkpoint, Limits, Step, WorkflowEngine},
};
use anyhow::Result;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex, MutexGuard};

/// A single Rust owner for the generic runtime lifecycle and durable store.
/// The lock is only held for deterministic admission transitions.  Database
/// work and provider callbacks happen after the lock is released.
pub struct NativeKernel {
    manager: Mutex<Manager>,
    store: SqliteStore,
    workflows: crate::workflow::WorkflowService,
}

impl NativeKernel {
    pub async fn open(store: SqliteStore, max_sessions: usize) -> Result<Arc<Self>> {
        Ok(Arc::new(Self {
            manager: Mutex::new(Manager::new(max_sessions)?),
            store,
            workflows: crate::workflow::WorkflowService::new(),
        }))
    }

    fn manager(&self) -> Result<MutexGuard<'_, Manager>> {
        self.manager
            .lock()
            .map_err(|_| anyhow::anyhow!("RUNTIME_MANAGER_POISONED"))
    }

    /// Reserve a runtime before any async route or process construction.
    pub fn open_runtime(&self, scope: &str, actor: &str, profile: &str) -> Result<RuntimeLease> {
        self.manager()?
            .open(
                Route {
                    scope: scope.into(),
                    actor: actor.into(),
                    profile: profile.into(),
                },
                false,
            )
            .map_err(|code| anyhow::anyhow!(code))
    }

    pub fn ready_runtime(&self, lease: &RuntimeLease) -> Result<()> {
        self.manager()?
            .opening(lease, false, true)
            .map_err(|code| anyhow::anyhow!(code))
    }

    pub fn preview_runtime(
        &self,
        current: &RuntimeLease,
        scope: &str,
        actor: &str,
        profile: &str,
        history: bool,
        transcript: bool,
    ) -> Result<(RuntimeLease, &'static str)> {
        self.manager()?
            .preview(
                current,
                Route {
                    scope: scope.into(),
                    actor: actor.into(),
                    profile: profile.into(),
                },
                history,
                transcript,
            )
            .map_err(|code| anyhow::anyhow!(code))
    }

    pub fn commit_runtime(&self, lease: &RuntimeLease) -> Result<()> {
        self.manager()?
            .commit(lease, false)
            .map_err(|code| anyhow::anyhow!(code))
    }

    pub fn release_runtime(&self, lease: &RuntimeLease) {
        if let Ok(mut manager) = self.manager() {
            manager.release(lease);
        }
    }

    pub fn close_runtimes(&self) {
        if let Ok(mut manager) = self.manager() {
            manager.close();
        }
    }

    pub fn runtime_stats(&self) -> Value {
        self.manager()
            .map(|manager| manager.stats())
            .unwrap_or_else(|_| json!({"closed":true}))
    }

    /// Queue transitions are fact-only.  Row reads and writes stay in the
    /// caller's transaction, while this Rust function supplies the shared
    /// admission/settlement/cancellation decision.
    pub fn queue_plan(&self, operation: &str, facts: Value) -> Result<Value> {
        inbox::queue(operation, &facts)
    }

    /// Durable idempotent admission.  The SQL adapter is Rust-owned and the
    /// returned Claim is safe to hand to a provider adapter or a worker.
    pub async fn begin(&self, lease: &Lease, request_id: &str, input: &Value) -> Result<Claim> {
        self.store.begin(lease, request_id, input).await
    }

    /// Durable lease admission with an explicit TTL and route binding.  This
    /// is the generic Host boundary used by products that keep their business
    /// job row in a separate database.
    pub async fn begin_with(
        &self,
        lease: &Lease,
        request_id: &str,
        input: &Value,
        lease_ms: u64,
        route: Option<&str>,
    ) -> Result<Claim> {
        self.store
            .begin_with(lease, request_id, input, lease_ms, route)
            .await
    }

    pub async fn heartbeat(&self, lease: &Lease) -> Result<()> {
        self.store.heartbeat(lease).await
    }

    /// Commit one validated runtime fact through the Rust reducer.  The
    /// reducer checks sequence, identity, source digest and lease fencing
    /// before advancing the durable ACK watermark.
    pub async fn commit(&self, lease: &Lease, fact: &Value) -> Result<crate::turn::Commit> {
        self.store.commit(lease, fact).await
    }

    /// Close a claim after an attempted dispatch.  This path keeps uncertain
    /// delivery evidence instead of asserting that the Worker never received
    /// the input.
    pub async fn reject_before_dispatch(&self, lease: &Lease, status: &str) -> Result<bool> {
        self.store.reject_before_dispatch(lease, status).await
    }

    pub async fn finish(&self, lease: &Lease, status: &str) -> Result<bool> {
        self.store.finish(lease, status).await
    }

    pub async fn recover(&self) -> Result<Vec<Lease>> {
        self.store.recover().await
    }

    pub fn store(&self) -> SqliteStore {
        self.store.clone()
    }

    /// Access the Rust-owned workflow lifecycle for this Host.  The service
    /// keeps one engine per opaque operation ID and is safe to share across
    /// thin protocol adapters.
    pub fn workflows(&self) -> &crate::workflow::WorkflowService {
        &self.workflows
    }

    /// Construct the Rust workflow state machine used by a native Host.
    pub fn workflow(
        &self,
        steps: Vec<Step>,
        limits: Limits,
        checkpoint: Option<Checkpoint>,
        concurrency: usize,
        reconcile: bool,
    ) -> Result<WorkflowEngine> {
        self.workflow_with_options(steps, limits, 0, checkpoint, concurrency, reconcile, None)
    }

    /// Construct a workflow with dynamic-extension and approval options. The
    /// shorter [`workflow`](Self::workflow) helper covers the common fixed DAG
    /// path while this method keeps the full Rust scheduler surface available
    /// to native Hosts.
    #[allow(clippy::too_many_arguments)]
    pub fn workflow_with_options(
        &self,
        steps: Vec<Step>,
        limits: Limits,
        prefix: usize,
        checkpoint: Option<Checkpoint>,
        concurrency: usize,
        reconcile: bool,
        decision: Option<(usize, bool)>,
    ) -> Result<WorkflowEngine> {
        WorkflowEngine::new(
            steps,
            limits,
            prefix,
            checkpoint,
            concurrency,
            reconcile,
            decision,
        )
        .map_err(|error| anyhow::anyhow!("WORKFLOW_INIT: {error:?}"))
    }
}

pub use agent_kernel::workflow::{
    WorkflowAction as NativeWorkflowAction, WorkflowStatus as NativeWorkflowStatus,
};
/// Re-export the native workflow vocabulary alongside the Host contract.
pub use agent_kernel::workflow::{WorkflowApproval, WorkflowRow, WorkflowSnapshot};

#[cfg(test)]
mod tests {
    use super::*;
    use agent_kernel::workflow::{Status, WorkflowAction};
    use serde_json::json;

    #[tokio::test]
    async fn all_four_responsibilities_run_without_node() -> Result<()> {
        fn workflow_result<T>(
            value: std::result::Result<T, agent_kernel::policy::workflow::Error>,
        ) -> Result<T> {
            value.map_err(|error| anyhow::anyhow!("workflow transition: {error:?}"))
        }

        let store = SqliteStore::open(":memory:").await?;
        let kernel = NativeKernel::open(store, 2).await?;

        let runtime = kernel.open_runtime("scope", "actor", "profile")?;
        kernel.ready_runtime(&runtime)?;
        assert_eq!(kernel.runtime_stats()["active"], 1);
        assert_eq!(
            kernel.queue_plan("reserve", json!({"existing":false,"next":true}))?["first"],
            true
        );
        let workflow = kernel.workflows().start(
            "native-workflow",
            vec![Step::default()],
            Limits::default(),
            1,
        )?;
        assert_eq!(workflow.revision, 0);
        assert!(matches!(
            kernel.workflows().advance("native-workflow", 0)?,
            crate::workflow::WorkflowTransition::Save {
                expected_revision: 0
            }
        ));
        kernel.workflows().commit("native-workflow", 0, true)?;

        let mut workflow = kernel.workflow(
            vec![
                Step::default(),
                Step {
                    parents: vec![0],
                    ..Step::default()
                },
            ],
            Limits::default(),
            None,
            1,
            false,
        )?;
        let save = workflow_result(workflow.poll(0))?;
        let expected = match save {
            WorkflowAction::Save { expected_revision } => expected_revision,
            other => panic!("{other:?}"),
        };
        workflow_result(workflow.acknowledge(expected, true))?;
        assert_eq!(workflow_result(workflow.poll(0))?, WorkflowAction::Run(0));
        workflow_result(workflow.complete(0, Status::Succeeded))?;
        let WorkflowAction::Save { expected_revision } = workflow_result(workflow.poll(0))? else {
            panic!("missing save")
        };
        workflow_result(workflow.acknowledge(expected_revision, true))?;
        assert_eq!(workflow_result(workflow.poll(0))?, WorkflowAction::Run(1));

        let lease = Lease::new("native-owner", "native-session", "native-run");
        assert!(
            kernel
                .begin(&lease, "request-1", &json!("hello"))
                .await?
                .created
        );
        assert!(kernel.finish(&lease, "interrupted").await?);
        kernel.release_runtime(&runtime);
        Ok(())
    }
}

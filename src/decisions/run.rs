//! Pure Run Registry decisions for Bot multi-Run execution.
//!
//! The registry contains only execution facts.  It does not open databases,
//! spawn processes, read credentials or inspect product authorization.  A
//! trusted Host supplies the immutable identity and the current runtime
//! revision, while this module enforces idempotency, lifecycle transitions,
//! parent/child boundaries, budgets, lane fencing and admission quotas.

use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Serialize};

use super::run_relation::{JoinResult, JoinStrategy, join_status, validate_parent_child};
use super::run_state::RunStatus;

const MAX_ID: usize = 512;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LaneKind {
    ForegroundChat,
    BackgroundTask,
    SubAgent,
    WorkflowStep,
    Approval,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RunIdentity {
    pub tenant_id: String,
    pub bot_id: String,
    pub bot_revision: String,
    pub session_id: String,
    pub task_id: String,
    pub run_id: String,
    pub lane_id: String,
    pub parent_run_id: Option<String>,
    pub root_run_id: String,
    pub context_snapshot_id: String,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub harness_id: String,
    pub model_ref: String,
    pub runtime_revision: String,
    pub attempt: u32,
}

#[derive(Clone, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct ResourceBudget {
    pub cpu_ms: u64,
    pub memory_mib: u64,
    pub pids: u64,
    pub file_bytes: u64,
    pub network_bytes: u64,
    pub tool_slots: u64,
    pub max_wall_time_ms: u64,
    pub max_child_runs: u32,
    pub max_depth: u16,
    pub max_tokens: u64,
}

impl ResourceBudget {
    pub fn fits_within(&self, remaining: &Self) -> bool {
        self.cpu_ms <= remaining.cpu_ms
            && self.memory_mib <= remaining.memory_mib
            && self.pids <= remaining.pids
            && self.file_bytes <= remaining.file_bytes
            && self.network_bytes <= remaining.network_bytes
            && self.tool_slots <= remaining.tool_slots
            && self.max_wall_time_ms <= remaining.max_wall_time_ms
            && self.max_child_runs <= remaining.max_child_runs
            && self.max_depth <= remaining.max_depth
            && self.max_tokens <= remaining.max_tokens
    }

    /// Child runs consume the parent's resource dimensions. `max_child_runs`
    /// and `max_depth` remain policy limits owned by each Run.
    pub fn fits_within_child(&self, remaining: &Self) -> bool {
        self.cpu_ms <= remaining.cpu_ms
            && self.memory_mib <= remaining.memory_mib
            && self.pids <= remaining.pids
            && self.file_bytes <= remaining.file_bytes
            && self.network_bytes <= remaining.network_bytes
            && self.tool_slots <= remaining.tool_slots
            && self.max_wall_time_ms <= remaining.max_wall_time_ms
            && self.max_tokens <= remaining.max_tokens
            && self.max_depth <= remaining.max_depth
    }

    pub fn subtract(&self, used: &Self) -> Self {
        Self {
            cpu_ms: self.cpu_ms.saturating_sub(used.cpu_ms),
            memory_mib: self.memory_mib.saturating_sub(used.memory_mib),
            pids: self.pids.saturating_sub(used.pids),
            file_bytes: self.file_bytes.saturating_sub(used.file_bytes),
            network_bytes: self.network_bytes.saturating_sub(used.network_bytes),
            tool_slots: self.tool_slots.saturating_sub(used.tool_slots),
            max_wall_time_ms: self.max_wall_time_ms.saturating_sub(used.max_wall_time_ms),
            max_child_runs: self.max_child_runs.saturating_sub(used.max_child_runs),
            max_depth: self.max_depth.saturating_sub(used.max_depth),
            max_tokens: self.max_tokens.saturating_sub(used.max_tokens),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RunSpec {
    pub identity: RunIdentity,
    pub lane_kind: LaneKind,
    pub resource_budget: ResourceBudget,
    pub workspace_write: bool,
    pub idempotency_key: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct LaneIdentity {
    pub lane_id: String,
    pub run_id: String,
    pub session_id: String,
    pub lane_kind: LaneKind,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct LaneState {
    pub identity: LaneIdentity,
    pub next_sequence: u64,
    pub ack_cursor: u64,
    pub open: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct RunRecord {
    pub spec: RunSpec,
    /// Depth from the root Run. A root has depth zero.
    pub depth: u16,
    pub status: RunStatus,
    pub lane: Option<LaneState>,
    pub budget_used: ResourceBudget,
    /// Budget reserved for direct children. Reservations prevent two child
    /// Runs from independently claiming the same parent capacity.
    pub budget_reserved: ResourceBudget,
    pub child_runs: Vec<String>,
    pub result_ref: Option<String>,
}

impl RunRecord {
    pub fn remaining_budget(&self) -> ResourceBudget {
        self.spec
            .resource_budget
            .subtract(&self.budget_used)
            .subtract(&self.budget_reserved)
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum RunError {
    InvalidId(&'static str),
    DuplicateIdempotency,
    IdempotencyConflict,
    UnknownRun,
    UnknownLane,
    RevisionMismatch,
    InvalidTransition { from: RunStatus, to: RunStatus },
    TerminalRun,
    AdmissionLimit(&'static str),
    ParentMismatch(&'static str),
    BudgetExceeded,
    DepthExceeded,
    ChildLimit,
    LaneConflict,
    AckRegression,
    SequenceOverflow,
}

impl fmt::Display for RunError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId(field) => write!(f, "RUN_INVALID_ID:{field}"),
            Self::DuplicateIdempotency => f.write_str("RUN_DUPLICATE_IDEMPOTENCY"),
            Self::IdempotencyConflict => f.write_str("RUN_IDEMPOTENCY_CONFLICT"),
            Self::UnknownRun => f.write_str("RUN_NOT_FOUND"),
            Self::UnknownLane => f.write_str("LANE_NOT_FOUND"),
            Self::RevisionMismatch => f.write_str("RUN_REVISION_MISMATCH"),
            Self::InvalidTransition { from, to } => {
                write!(f, "RUN_INVALID_TRANSITION:{from:?}->{to:?}")
            }
            Self::TerminalRun => f.write_str("RUN_TERMINAL"),
            Self::AdmissionLimit(code) => write!(f, "RUN_ADMISSION_LIMIT:{code}"),
            Self::ParentMismatch(code) => write!(f, "{code}"),
            Self::BudgetExceeded => f.write_str("RUN_BUDGET_EXCEEDED"),
            Self::DepthExceeded => f.write_str("RUN_DEPTH_EXCEEDED"),
            Self::ChildLimit => f.write_str("RUN_CHILD_LIMIT"),
            Self::LaneConflict => f.write_str("LANE_CONFLICT"),
            Self::AckRegression => f.write_str("LANE_ACK_REGRESSION"),
            Self::SequenceOverflow => f.write_str("LANE_SEQUENCE_EXHAUSTED"),
        }
    }
}

impl std::error::Error for RunError {}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RegistryLimits {
    pub max_runs: usize,
    pub max_active_runs: usize,
    pub max_tenant_active: usize,
    pub max_bot_active: usize,
    pub max_harness_active: usize,
    pub max_session_foreground: usize,
    pub max_workspace_writers: usize,
}

impl Default for RegistryLimits {
    fn default() -> Self {
        Self {
            max_runs: 4096,
            max_active_runs: 1024,
            max_tenant_active: 256,
            max_bot_active: 128,
            max_harness_active: 128,
            max_session_foreground: 1,
            max_workspace_writers: 1,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CreateResult {
    pub record: RunRecord,
    pub created: bool,
}

#[derive(Default)]
pub struct RunRegistry {
    limits: RegistryLimits,
    runs: HashMap<String, RunRecord>,
    idempotency: HashMap<String, String>,
}

impl RunRegistry {
    pub fn new(limits: RegistryLimits) -> Self {
        Self {
            limits,
            ..Self::default()
        }
    }

    pub fn limits(&self) -> &RegistryLimits {
        &self.limits
    }

    pub fn get(&self, run_id: &str) -> Option<&RunRecord> {
        self.runs.get(run_id)
    }

    pub fn list(&self, tenant_id: Option<&str>) -> Vec<&RunRecord> {
        let mut records = self
            .runs
            .values()
            .filter(|run| tenant_id.is_none_or(|tenant| run.spec.identity.tenant_id == tenant))
            .collect::<Vec<_>>();
        records.sort_by(|left, right| left.spec.identity.run_id.cmp(&right.spec.identity.run_id));
        records
    }

    pub fn create(&mut self, spec: RunSpec) -> Result<CreateResult, RunError> {
        validate_spec(&spec)?;
        if let Some(existing_id) = self.idempotency.get(&spec.idempotency_key) {
            let existing = self.runs.get(existing_id).ok_or(RunError::UnknownRun)?;
            if existing.spec == spec {
                return Ok(CreateResult {
                    record: existing.clone(),
                    created: false,
                });
            }
            return Err(RunError::IdempotencyConflict);
        }
        if let Some(existing) = self.runs.get(&spec.identity.run_id) {
            if existing.spec == spec {
                return Ok(CreateResult {
                    record: existing.clone(),
                    created: false,
                });
            }
            return Err(RunError::DuplicateIdempotency);
        }
        if self
            .runs
            .values()
            .any(|run| run.spec.identity.lane_id == spec.identity.lane_id)
        {
            return Err(RunError::LaneConflict);
        }
        if self.runs.len() >= self.limits.max_runs {
            return Err(RunError::AdmissionLimit("max_runs"));
        }
        let mut depth = 0;
        if let Some(parent_id) = &spec.identity.parent_run_id {
            let parent = self.runs.get(parent_id).ok_or(RunError::UnknownRun)?;
            if parent.status.terminal() {
                return Err(RunError::ParentMismatch("RUN_PARENT_TERMINAL"));
            }
            validate_parent_child(
                &parent.spec.identity.run_id,
                &parent.spec.identity.tenant_id,
                &parent.spec.identity.root_run_id,
                spec.identity.parent_run_id.as_deref(),
                &spec.identity.tenant_id,
                &spec.identity.root_run_id,
            )
            .map_err(RunError::ParentMismatch)?;
            if parent.child_runs.len() >= parent.spec.resource_budget.max_child_runs as usize {
                return Err(RunError::ChildLimit);
            }
            depth = parent.depth.checked_add(1).ok_or(RunError::DepthExceeded)?;
            if depth > parent.spec.resource_budget.max_depth {
                return Err(RunError::DepthExceeded);
            }
            if !spec
                .resource_budget
                .fits_within_child(&parent.remaining_budget())
            {
                return Err(RunError::BudgetExceeded);
            }
        }
        let run_id = spec.identity.run_id.clone();
        let idempotency_key = spec.idempotency_key.clone();
        let record = RunRecord {
            spec,
            depth,
            status: RunStatus::Created,
            lane: None,
            budget_used: ResourceBudget::default(),
            budget_reserved: ResourceBudget::default(),
            child_runs: Vec::new(),
            result_ref: None,
        };
        if let Some(parent_id) = &record.spec.identity.parent_run_id {
            let parent = self.runs.get_mut(parent_id).ok_or(RunError::UnknownRun)?;
            parent.child_runs.push(run_id.clone());
            parent.budget_reserved = add_budget(
                &parent.budget_reserved,
                &resource_only(&record.spec.resource_budget),
            )?;
        }
        self.idempotency.insert(idempotency_key, run_id.clone());
        self.runs.insert(run_id, record.clone());
        Ok(CreateResult {
            record,
            created: true,
        })
    }

    pub fn admit(&mut self, run_id: &str, revision: &str) -> Result<RunStatus, RunError> {
        self.check_revision(run_id, revision)?;
        let record = self.runs.get(run_id).ok_or(RunError::UnknownRun)?;
        if record.status != RunStatus::Created {
            return if record.status.active() {
                Ok(record.status)
            } else {
                Err(RunError::TerminalRun)
            };
        }
        self.check_limits(record)?;
        let record = self.runs.get_mut(run_id).ok_or(RunError::UnknownRun)?;
        record.status = RunStatus::Admitted;
        Ok(record.status)
    }

    pub fn transition(
        &mut self,
        run_id: &str,
        revision: &str,
        next: RunStatus,
    ) -> Result<RunStatus, RunError> {
        self.check_revision(run_id, revision)?;
        let record = self.runs.get_mut(run_id).ok_or(RunError::UnknownRun)?;
        if record.status == next {
            return Ok(next);
        }
        if record.status.terminal() {
            return Err(RunError::TerminalRun);
        }
        if !record.status.can_transition(next) {
            return Err(RunError::InvalidTransition {
                from: record.status,
                to: next,
            });
        }
        record.status = next;
        Ok(next)
    }

    pub fn bind_lane(
        &mut self,
        run_id: &str,
        revision: &str,
        lane: LaneIdentity,
    ) -> Result<LaneState, RunError> {
        self.check_revision(run_id, revision)?;
        let current = self.runs.get(run_id).ok_or(RunError::UnknownRun)?;
        if lane.lane_id != current.spec.identity.lane_id
            || lane.run_id != run_id
            || lane.session_id != current.spec.identity.session_id
            || lane.lane_kind != current.spec.lane_kind
        {
            return Err(RunError::LaneConflict);
        }
        let record = self.runs.get_mut(run_id).ok_or(RunError::UnknownRun)?;
        if let Some(existing) = &record.lane {
            if existing.identity == lane {
                return Ok(existing.clone());
            }
            return Err(RunError::LaneConflict);
        }
        let state = LaneState {
            identity: lane,
            next_sequence: 0,
            ack_cursor: 0,
            open: true,
        };
        record.lane = Some(state.clone());
        Ok(state)
    }

    pub fn next_event(&mut self, run_id: &str, revision: &str) -> Result<u64, RunError> {
        self.check_revision(run_id, revision)?;
        let lane = self
            .runs
            .get_mut(run_id)
            .ok_or(RunError::UnknownRun)?
            .lane
            .as_mut()
            .ok_or(RunError::UnknownLane)?;
        if !lane.open {
            return Err(RunError::UnknownLane);
        }
        lane.next_sequence = lane
            .next_sequence
            .checked_add(1)
            .ok_or(RunError::SequenceOverflow)?;
        Ok(lane.next_sequence)
    }

    pub fn ack(&mut self, run_id: &str, revision: &str, cursor: u64) -> Result<u64, RunError> {
        self.check_revision(run_id, revision)?;
        let lane = self
            .runs
            .get_mut(run_id)
            .ok_or(RunError::UnknownRun)?
            .lane
            .as_mut()
            .ok_or(RunError::UnknownLane)?;
        if cursor < lane.ack_cursor || cursor > lane.next_sequence {
            return Err(RunError::AckRegression);
        }
        lane.ack_cursor = cursor;
        Ok(cursor)
    }

    pub fn close_lane(&mut self, run_id: &str, revision: &str) -> Result<(), RunError> {
        self.check_revision(run_id, revision)?;
        let lane = self
            .runs
            .get_mut(run_id)
            .ok_or(RunError::UnknownRun)?
            .lane
            .as_mut()
            .ok_or(RunError::UnknownLane)?;
        lane.open = false;
        Ok(())
    }

    pub fn consume_budget(
        &mut self,
        run_id: &str,
        revision: &str,
        usage: ResourceBudget,
    ) -> Result<ResourceBudget, RunError> {
        self.check_revision(run_id, revision)?;
        let record = self.runs.get_mut(run_id).ok_or(RunError::UnknownRun)?;
        if record.status.terminal() {
            return Err(RunError::TerminalRun);
        }
        if !usage.fits_within(&record.remaining_budget()) {
            return Err(RunError::BudgetExceeded);
        }
        record.budget_used = add_budget(&record.budget_used, &usage)?;
        Ok(record.remaining_budget())
    }

    pub fn spawn(
        &mut self,
        parent_id: &str,
        parent_revision: &str,
        spec: RunSpec,
    ) -> Result<CreateResult, RunError> {
        self.check_revision(parent_id, parent_revision)?;
        let parent_status = self.runs.get(parent_id).ok_or(RunError::UnknownRun)?.status;
        if parent_status.terminal() {
            return Err(RunError::TerminalRun);
        }
        self.create(spec)
    }

    pub fn join(&self, parent_id: &str, strategy: JoinStrategy) -> Result<JoinResult, RunError> {
        let parent = self.runs.get(parent_id).ok_or(RunError::UnknownRun)?;
        Ok(join_status(
            strategy,
            parent
                .child_runs
                .iter()
                .filter_map(|id| self.runs.get(id).map(|r| (id.clone(), r.status))),
        ))
    }

    fn check_revision(&self, run_id: &str, revision: &str) -> Result<(), RunError> {
        let record = self.runs.get(run_id).ok_or(RunError::UnknownRun)?;
        if record.spec.identity.runtime_revision != revision {
            return Err(RunError::RevisionMismatch);
        }
        Ok(())
    }

    fn check_limits(&self, target: &RunRecord) -> Result<(), RunError> {
        let active = self
            .runs
            .values()
            .filter(|r| r.status.active())
            .collect::<Vec<_>>();
        if active.len() >= self.limits.max_active_runs {
            return Err(RunError::AdmissionLimit("max_active_runs"));
        }
        if active
            .iter()
            .filter(|r| r.spec.identity.tenant_id == target.spec.identity.tenant_id)
            .count()
            >= self.limits.max_tenant_active
        {
            return Err(RunError::AdmissionLimit("max_tenant_active"));
        }
        if active
            .iter()
            .filter(|r| r.spec.identity.bot_id == target.spec.identity.bot_id)
            .count()
            >= self.limits.max_bot_active
        {
            return Err(RunError::AdmissionLimit("max_bot_active"));
        }
        if active
            .iter()
            .filter(|r| r.spec.identity.harness_id == target.spec.identity.harness_id)
            .count()
            >= self.limits.max_harness_active
        {
            return Err(RunError::AdmissionLimit("max_harness_active"));
        }
        if matches!(target.spec.lane_kind, LaneKind::ForegroundChat)
            && active
                .iter()
                .filter(|r| {
                    r.spec.identity.session_id == target.spec.identity.session_id
                        && matches!(r.spec.lane_kind, LaneKind::ForegroundChat)
                })
                .count()
                >= self.limits.max_session_foreground
        {
            return Err(RunError::AdmissionLimit("max_session_foreground"));
        }
        if target.spec.workspace_write
            && active
                .iter()
                .filter(|r| {
                    r.spec.identity.workspace_ref == target.spec.identity.workspace_ref
                        && r.spec.workspace_write
                })
                .count()
                >= self.limits.max_workspace_writers
        {
            return Err(RunError::AdmissionLimit("max_workspace_writers"));
        }
        Ok(())
    }
}

fn add_budget(left: &ResourceBudget, right: &ResourceBudget) -> Result<ResourceBudget, RunError> {
    let add = |a: u64, b: u64| a.checked_add(b).ok_or(RunError::BudgetExceeded);
    Ok(ResourceBudget {
        cpu_ms: add(left.cpu_ms, right.cpu_ms)?,
        memory_mib: add(left.memory_mib, right.memory_mib)?,
        pids: add(left.pids, right.pids)?,
        file_bytes: add(left.file_bytes, right.file_bytes)?,
        network_bytes: add(left.network_bytes, right.network_bytes)?,
        tool_slots: add(left.tool_slots, right.tool_slots)?,
        max_wall_time_ms: add(left.max_wall_time_ms, right.max_wall_time_ms)?,
        max_child_runs: left
            .max_child_runs
            .checked_add(right.max_child_runs)
            .ok_or(RunError::BudgetExceeded)?,
        max_depth: left
            .max_depth
            .checked_add(right.max_depth)
            .ok_or(RunError::BudgetExceeded)?,
        max_tokens: add(left.max_tokens, right.max_tokens)?,
    })
}

fn resource_only(value: &ResourceBudget) -> ResourceBudget {
    ResourceBudget {
        cpu_ms: value.cpu_ms,
        memory_mib: value.memory_mib,
        pids: value.pids,
        file_bytes: value.file_bytes,
        network_bytes: value.network_bytes,
        tool_slots: value.tool_slots,
        max_wall_time_ms: value.max_wall_time_ms,
        max_tokens: value.max_tokens,
        ..Default::default()
    }
}

fn validate_spec(spec: &RunSpec) -> Result<(), RunError> {
    let i = &spec.identity;
    for (name, value) in [
        ("tenant_id", &i.tenant_id),
        ("bot_id", &i.bot_id),
        ("bot_revision", &i.bot_revision),
        ("session_id", &i.session_id),
        ("task_id", &i.task_id),
        ("run_id", &i.run_id),
        ("lane_id", &i.lane_id),
        ("root_run_id", &i.root_run_id),
        ("context_snapshot_id", &i.context_snapshot_id),
        ("workspace_ref", &i.workspace_ref),
        ("policy_ref", &i.policy_ref),
        ("harness_id", &i.harness_id),
        ("model_ref", &i.model_ref),
        ("runtime_revision", &i.runtime_revision),
        ("idempotency_key", &spec.idempotency_key),
    ] {
        if value.trim().is_empty() || value.len() > MAX_ID || value.chars().any(char::is_whitespace)
        {
            return Err(RunError::InvalidId(name));
        }
    }
    if i.parent_run_id.is_none() && i.root_run_id != i.run_id {
        return Err(RunError::ParentMismatch("RUN_ROOT_MISMATCH"));
    }
    if spec.resource_budget.max_depth == 0 {
        return Err(RunError::DepthExceeded);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(run: &str, parent: Option<&str>) -> RunSpec {
        RunSpec {
            identity: RunIdentity {
                tenant_id: "tenant".into(),
                bot_id: "bot".into(),
                bot_revision: "b1".into(),
                session_id: "session".into(),
                task_id: format!("task-{run}"),
                run_id: run.into(),
                lane_id: format!("lane-{run}"),
                parent_run_id: parent.map(str::to_owned),
                root_run_id: parent.map_or_else(|| run.into(), |_| "root".into()),
                context_snapshot_id: "ctx".into(),
                workspace_ref: "workspace".into(),
                policy_ref: "policy".into(),
                harness_id: "codex".into(),
                model_ref: "model".into(),
                runtime_revision: "rev-1".into(),
                attempt: 1,
            },
            lane_kind: LaneKind::BackgroundTask,
            resource_budget: ResourceBudget {
                cpu_ms: 100,
                memory_mib: 128,
                max_child_runs: 2,
                max_depth: 3,
                max_tokens: 1000,
                ..Default::default()
            },
            workspace_write: false,
            idempotency_key: format!("key-{run}"),
        }
    }

    #[test]
    fn create_is_idempotent_and_revision_fences_late_writes() {
        let mut registry = RunRegistry::new(RegistryLimits::default());
        let first = registry.create(spec("root", None)).unwrap();
        assert!(first.created);
        assert!(!registry.create(spec("root", None)).unwrap().created);
        assert_eq!(
            registry.admit("root", "old"),
            Err(RunError::RevisionMismatch)
        );
        assert_eq!(registry.admit("root", "rev-1"), Ok(RunStatus::Admitted));
        assert_eq!(
            registry.transition("root", "rev-1", RunStatus::Starting),
            Ok(RunStatus::Starting)
        );
        assert_eq!(
            registry.transition("root", "rev-1", RunStatus::Completed),
            Err(RunError::InvalidTransition {
                from: RunStatus::Starting,
                to: RunStatus::Completed
            })
        );
    }

    #[test]
    fn parent_child_join_and_lane_sequences_are_independent() {
        let mut registry = RunRegistry::new(RegistryLimits::default());
        registry.create(spec("root", None)).unwrap();
        registry.admit("root", "rev-1").unwrap();
        registry
            .transition("root", "rev-1", RunStatus::Starting)
            .unwrap();
        registry
            .transition("root", "rev-1", RunStatus::Active)
            .unwrap();
        let child = registry.create(spec("child", Some("root"))).unwrap();
        assert!(child.created);
        registry
            .bind_lane(
                "root",
                "rev-1",
                LaneIdentity {
                    lane_id: "lane-root".into(),
                    run_id: "root".into(),
                    session_id: "session".into(),
                    lane_kind: LaneKind::BackgroundTask,
                },
            )
            .unwrap();
        assert_eq!(registry.next_event("root", "rev-1"), Ok(1));
        assert_eq!(registry.ack("root", "rev-1", 1), Ok(1));
        assert_eq!(
            registry.bind_lane(
                "root",
                "rev-1",
                LaneIdentity {
                    lane_id: "forged".into(),
                    run_id: "root".into(),
                    session_id: "session".into(),
                    lane_kind: LaneKind::BackgroundTask,
                },
            ),
            Err(RunError::LaneConflict)
        );
        registry
            .bind_lane(
                "child",
                "rev-1",
                LaneIdentity {
                    lane_id: "lane-child".into(),
                    run_id: "child".into(),
                    session_id: "session".into(),
                    lane_kind: LaneKind::BackgroundTask,
                },
            )
            .unwrap();
        assert_eq!(registry.next_event("child", "rev-1"), Ok(1));
        registry.admit("child", "rev-1").unwrap();
        registry
            .transition("child", "rev-1", RunStatus::Starting)
            .unwrap();
        registry
            .transition("child", "rev-1", RunStatus::Active)
            .unwrap();
        registry
            .transition("child", "rev-1", RunStatus::Completed)
            .unwrap();
        assert_eq!(
            registry.join("root", JoinStrategy::All).unwrap().status,
            super::super::run_relation::JoinStatus::Completed
        );
    }

    #[test]
    fn quotas_and_budget_are_enforced() {
        let limits = RegistryLimits {
            max_bot_active: 1,
            ..RegistryLimits::default()
        };
        let mut registry = RunRegistry::new(limits);
        registry.create(spec("a", None)).unwrap();
        registry.admit("a", "rev-1").unwrap();
        registry.create(spec("b", None)).unwrap();
        assert_eq!(
            registry.admit("b", "rev-1"),
            Err(RunError::AdmissionLimit("max_bot_active"))
        );
        assert_eq!(
            registry.consume_budget(
                "a",
                "rev-1",
                ResourceBudget {
                    cpu_ms: 101,
                    ..Default::default()
                }
            ),
            Err(RunError::BudgetExceeded)
        );
    }

    #[test]
    fn child_budget_is_reserved_once_and_cannot_be_double_claimed() {
        let mut registry = RunRegistry::new(RegistryLimits::default());
        registry.create(spec("root", None)).unwrap();
        let mut first = spec("child-a", Some("root"));
        first.resource_budget.cpu_ms = 60;
        registry.create(first).unwrap();
        let mut second = spec("child-b", Some("root"));
        second.resource_budget.cpu_ms = 50;
        assert_eq!(registry.create(second), Err(RunError::BudgetExceeded));
        assert_eq!(registry.get("root").unwrap().remaining_budget().cpu_ms, 40);
    }
}

//! Deterministic Fleet Control Plane primitives.
//!
//! This crate owns scheduling facts and decisions only. Product identity,
//! credentials, database transactions and harness callbacks stay in the
//! trusted Host. Every mutation is fenced by an immutable run revision and a
//! node lease epoch so a late worker cannot change a newer run.

use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet, VecDeque};
use std::fmt;

pub type RunId = String;
pub type TaskId = String;
pub type NodeId = String;
pub type TenantId = String;
pub type BotId = String;
pub type SessionId = String;
pub type HarnessId = String;

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct ResourceBudget {
    pub cpu_ms: u64,
    pub memory_mib: u64,
    pub pids: u32,
    pub file_bytes: u64,
    /// Maximum number of files the run may create or retain in its workspace.
    #[serde(default = "default_max_files")]
    pub file_count: u64,
    pub network_bytes: u64,
    pub tool_slots: u32,
    pub max_wall_time_ms: u64,
    pub max_child_runs: u32,
    pub max_depth: u16,
}

impl Default for ResourceBudget {
    fn default() -> Self {
        Self {
            cpu_ms: 60_000,
            memory_mib: 1_024,
            pids: 64,
            file_bytes: 100 * 1024 * 1024,
            file_count: default_max_files(),
            network_bytes: 100 * 1024 * 1024,
            tool_slots: 8,
            max_wall_time_ms: 300_000,
            max_child_runs: 4,
            max_depth: 2,
        }
    }
}

const fn default_max_files() -> u64 {
    10_000
}

impl ResourceBudget {
    pub fn can_delegate(&self, child: &Self) -> bool {
        self.can_delegate_from(&ResourceUsage::default(), child)
    }

    pub fn can_delegate_from(&self, used: &ResourceUsage, child: &Self) -> bool {
        used.cpu_ms.saturating_add(child.cpu_ms) <= self.cpu_ms
            && used.memory_mib.saturating_add(child.memory_mib) <= self.memory_mib
            && used.pids.saturating_add(child.pids) <= self.pids
            && used.file_bytes.saturating_add(child.file_bytes) <= self.file_bytes
            && used.file_count.saturating_add(child.file_count) <= self.file_count
            && used.network_bytes.saturating_add(child.network_bytes) <= self.network_bytes
            && used.tool_slots.saturating_add(child.tool_slots) <= self.tool_slots
            && child.max_wall_time_ms <= self.max_wall_time_ms
            && child.max_depth <= self.max_depth
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub struct ResourceUsage {
    pub cpu_ms: u64,
    pub memory_mib: u64,
    pub pids: u32,
    pub file_bytes: u64,
    /// Number of files observed by the run. Older serialized usage records
    /// omit this field, so decode them as zero for compatibility.
    #[serde(default)]
    pub file_count: u64,
    pub network_bytes: u64,
    pub tool_slots: u32,
}

impl ResourceUsage {
    fn reserve_budget(&mut self, budget: &ResourceBudget) {
        self.cpu_ms = self.cpu_ms.saturating_add(budget.cpu_ms);
        self.memory_mib = self.memory_mib.saturating_add(budget.memory_mib);
        self.pids = self.pids.saturating_add(budget.pids);
        self.file_bytes = self.file_bytes.saturating_add(budget.file_bytes);
        self.file_count = self.file_count.saturating_add(budget.file_count);
        self.network_bytes = self.network_bytes.saturating_add(budget.network_bytes);
        self.tool_slots = self.tool_slots.saturating_add(budget.tool_slots);
    }

    fn exceeds(&self, budget: &ResourceBudget) -> bool {
        self.cpu_ms > budget.cpu_ms
            || self.memory_mib > budget.memory_mib
            || self.pids > budget.pids
            || self.file_bytes > budget.file_bytes
            || self.file_count > budget.file_count
            || self.network_bytes > budget.network_bytes
            || self.tool_slots > budget.tool_slots
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum RunStatus {
    Created,
    Queued,
    Admitted,
    Starting,
    Active,
    Waiting,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

impl RunStatus {
    pub fn terminal(&self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }

    fn can_transition_to(&self, next: &Self) -> bool {
        use RunStatus::*;
        matches!(
            (self, next),
            (Created, Queued | Cancelled)
                | (Queued, Admitted | Cancelled | Interrupted)
                | (Admitted, Starting | Active | Cancelled | Interrupted)
                | (
                    Starting,
                    Active | Waiting | Completed | Failed | Cancelled | Interrupted
                )
                | (
                    Active,
                    Waiting | Completed | Failed | Cancelled | Interrupted
                )
                | (
                    Waiting,
                    Active | Completed | Failed | Cancelled | Interrupted
                )
        )
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum LaneKind {
    ForegroundChat,
    BackgroundTask,
    SubAgent,
    WorkflowStep,
    Approval,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct LaneIdentity {
    pub lane_id: String,
    pub run_id: RunId,
    pub session_id: SessionId,
    pub kind: LaneKind,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RunSpec {
    pub run_id: RunId,
    pub idempotency_key: String,
    pub tenant_id: TenantId,
    pub user_id: String,
    pub bot_id: BotId,
    pub task_id: TaskId,
    pub session_id: SessionId,
    pub harness_id: HarnessId,
    pub workspace_ref: Option<String>,
    pub workspace_write: bool,
    pub parent_run_id: Option<RunId>,
    pub root_run_id: RunId,
    pub context_snapshot_id: String,
    pub runtime_revision: String,
    pub revision: u64,
    pub priority: u8,
    pub lane_kind: LaneKind,
    pub budget: ResourceBudget,
    pub depth: u16,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RunRecord {
    pub spec: RunSpec,
    pub lane: LaneIdentity,
    pub status: RunStatus,
    pub node_id: Option<NodeId>,
    pub lease_epoch: u64,
    pub attempt: u32,
    pub result_ref: Option<String>,
    pub error_code: Option<String>,
    pub usage: ResourceUsage,
    pub child_budget_reserved: ResourceUsage,
    pub created_seq: u64,
    pub started_seq: Option<u64>,
    pub finished_seq: Option<u64>,
    pub children: Vec<RunId>,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NodeCapacity {
    pub max_active_runs: u32,
    pub memory_mib: u64,
}

impl Default for NodeCapacity {
    fn default() -> Self {
        Self {
            max_active_runs: 32,
            memory_mib: 32 * 1024,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NodeRegistration {
    pub node_id: NodeId,
    pub kernel_version: String,
    pub host_version: String,
    pub harnesses: Vec<HarnessId>,
    pub capacity: NodeCapacity,
    pub now_ms: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NodeRecord {
    pub registration: NodeRegistration,
    pub active_runs: u32,
    pub reserved_memory_mib: u64,
    pub queue_len: u32,
    pub draining: bool,
    pub last_heartbeat_ms: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct RunLease {
    pub run_id: RunId,
    pub node_id: NodeId,
    pub epoch: u64,
    pub revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct FleetQuotas {
    pub tenant_max_active: u32,
    pub user_max_active: u32,
    pub bot_max_active: u32,
    pub session_max_active: u32,
    pub harness_max_active: u32,
    pub workspace_max_writers: u32,
    pub parent_max_children: u32,
    pub node_max_active: u32,
}

impl Default for FleetQuotas {
    fn default() -> Self {
        Self {
            tenant_max_active: 50,
            user_max_active: 8,
            bot_max_active: 20,
            session_max_active: 1,
            harness_max_active: 10,
            workspace_max_writers: 1,
            parent_max_children: 8,
            node_max_active: 32,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct NodeHeartbeat {
    pub node_id: NodeId,
    pub now_ms: u64,
    pub active_runs: u32,
    pub queue_len: u32,
    pub memory_used_mib: u64,
    pub draining: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum FleetEventKind {
    #[serde(rename = "node.registered")]
    NodeRegistered,
    #[serde(rename = "node.heartbeat")]
    NodeHeartbeat,
    #[serde(rename = "node.draining")]
    NodeDraining,
    #[serde(rename = "node.lost")]
    NodeLost,
    #[serde(rename = "run.created")]
    RunCreated,
    #[serde(rename = "run.queued")]
    RunQueued,
    #[serde(rename = "run.admitted")]
    RunAdmitted,
    #[serde(rename = "run.started")]
    RunStarted,
    #[serde(rename = "run.waiting")]
    RunWaiting,
    #[serde(rename = "run.completed")]
    RunCompleted,
    #[serde(rename = "run.failed")]
    RunFailed,
    #[serde(rename = "run.cancelled")]
    RunCancelled,
    #[serde(rename = "run.interrupted")]
    RunInterrupted,
    #[serde(rename = "run.reassigned")]
    RunReassigned,
    #[serde(rename = "run.spawned")]
    RunSpawned,
    #[serde(rename = "run.joined")]
    RunJoined,
    #[serde(rename = "run.budget_consumed")]
    BudgetConsumed,
    #[serde(rename = "run.resource_warning")]
    ResourceWarning,
    #[serde(rename = "run.resource_exceeded")]
    ResourceExceeded,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct FleetEvent {
    pub sequence: u64,
    pub kind: FleetEventKind,
    pub tenant_id: TenantId,
    pub bot_id: BotId,
    pub task_id: TaskId,
    pub run_id: Option<RunId>,
    pub lane_id: Option<String>,
    pub root_run_id: Option<RunId>,
    pub revision: u64,
    pub node_id: Option<NodeId>,
}

/// A bounded, tenant-filtered event page suitable for a Host transport.
/// `next_cursor` is the last durable sequence returned, so a caller can
/// persist it before acknowledging the page and resume without duplicates.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct FleetEventPage {
    pub after: u64,
    pub next_cursor: u64,
    pub events: Vec<FleetEvent>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum JoinStrategy {
    All,
    AnySuccess,
    CollectSuccess,
    FailFast,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub enum JoinStatus {
    Pending,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct JoinResult {
    pub status: JoinStatus,
    pub result_refs: Vec<String>,
    pub failed_runs: Vec<RunId>,
    pub cancelled_runs: Vec<RunId>,
    pub partial: bool,
    pub unconfirmed: bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum FleetError {
    DuplicateRun,
    IdempotencyConflict,
    UnknownRun,
    UnknownNode,
    DuplicateNode,
    UnknownParent,
    ParentTerminal,
    InvalidTransition { from: RunStatus, to: RunStatus },
    RevisionMismatch,
    StaleLease,
    ParentDepthExceeded,
    ParentChildrenExceeded,
    BudgetExceeded,
    QuotaExceeded(&'static str),
    NoEligibleNode,
    NodeDraining,
    NotOwner,
    InvalidHeartbeat,
    InvalidSnapshot(&'static str),
    InvalidEventCursor,
}

impl fmt::Display for FleetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::DuplicateRun => write!(f, "run already exists"),
            Self::IdempotencyConflict => write!(f, "idempotency key belongs to a different run"),
            Self::UnknownRun => write!(f, "unknown run"),
            Self::UnknownNode => write!(f, "unknown node"),
            Self::DuplicateNode => write!(f, "node is already registered"),
            Self::UnknownParent => write!(f, "unknown parent run"),
            Self::ParentTerminal => write!(f, "parent run is already terminal"),
            Self::InvalidTransition { from, to } => {
                write!(f, "invalid run transition {from:?} -> {to:?}")
            }
            Self::RevisionMismatch => write!(f, "run revision mismatch"),
            Self::StaleLease => write!(f, "stale or invalid run lease"),
            Self::ParentDepthExceeded => write!(f, "parent run depth exceeded"),
            Self::ParentChildrenExceeded => write!(f, "parent run child limit exceeded"),
            Self::BudgetExceeded => write!(f, "child budget exceeds parent budget"),
            Self::QuotaExceeded(kind) => write!(f, "quota exceeded: {kind}"),
            Self::NoEligibleNode => write!(f, "no eligible node"),
            Self::NodeDraining => write!(f, "node is draining"),
            Self::NotOwner => write!(f, "run is owned by another node"),
            Self::InvalidHeartbeat => write!(f, "heartbeat is stale"),
            Self::InvalidSnapshot(reason) => write!(f, "invalid fleet snapshot: {reason}"),
            Self::InvalidEventCursor => write!(f, "invalid fleet event cursor or page size"),
        }
    }
}

impl std::error::Error for FleetError {}

#[derive(Clone, Debug)]
pub struct FleetScheduler {
    quotas: FleetQuotas,
    nodes: HashMap<NodeId, NodeRecord>,
    runs: HashMap<RunId, RunRecord>,
    idempotency: HashMap<String, RunId>,
    queue: VecDeque<RunId>,
    events: Vec<FleetEvent>,
    sequence: u64,
    last_tenant: Option<TenantId>,
}

/// Versioned control-plane state that can be persisted by the trusted Host.
///
/// A snapshot contains scheduling facts only. Credentials, transport handles,
/// process IDs and product records remain outside the fleet crate. Restoring a
/// snapshot always fences leases from the previous process and queues any
/// non-terminal run that was owned by a node, so a restarted host cannot accept
/// late completions from the old process.
#[derive(Clone, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub struct FleetSnapshot {
    pub format_version: u16,
    pub quotas: FleetQuotas,
    pub nodes: HashMap<NodeId, NodeRecord>,
    pub runs: HashMap<RunId, RunRecord>,
    pub idempotency: HashMap<String, RunId>,
    pub queue: VecDeque<RunId>,
    pub events: Vec<FleetEvent>,
    pub sequence: u64,
    pub last_tenant: Option<TenantId>,
}

pub const FLEET_SNAPSHOT_VERSION: u16 = 1;

impl FleetScheduler {
    pub fn new(quotas: FleetQuotas) -> Self {
        Self {
            quotas,
            nodes: HashMap::new(),
            runs: HashMap::new(),
            idempotency: HashMap::new(),
            queue: VecDeque::new(),
            events: Vec::new(),
            sequence: 0,
            last_tenant: None,
        }
    }

    pub fn quotas(&self) -> &FleetQuotas {
        &self.quotas
    }

    /// Export the complete deterministic control-plane state.
    pub fn snapshot(&self) -> FleetSnapshot {
        FleetSnapshot {
            format_version: FLEET_SNAPSHOT_VERSION,
            quotas: self.quotas.clone(),
            nodes: self.nodes.clone(),
            runs: self.runs.clone(),
            idempotency: self.idempotency.clone(),
            queue: self.queue.clone(),
            events: self.events.clone(),
            sequence: self.sequence,
            last_tenant: self.last_tenant.clone(),
        }
    }

    /// Encode the control-plane snapshot for a Host-owned durable store.
    ///
    /// The returned JSON contains scheduling facts only. Callers must persist
    /// it transactionally with their own run/event records and must never add
    /// credentials or process handles to this payload.
    pub fn snapshot_json(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(&self.snapshot())
    }

    /// Restore a scheduler from a previously persisted JSON snapshot.
    ///
    /// Parsing and semantic validation are both performed before any state is
    /// returned. A malformed or stale snapshot fails closed.
    pub fn restore_json(input: &str) -> Result<Self, FleetError> {
        let snapshot: FleetSnapshot =
            serde_json::from_str(input).map_err(|_| FleetError::InvalidSnapshot("invalid json"))?;
        Self::restore(snapshot)
    }

    /// Restore a scheduler after a host restart.
    ///
    /// Nodes from the old process are marked draining and must register again
    /// before they can receive work. Every non-terminal run that had an owner
    /// is requeued with a bumped lease epoch and a new attempt. This makes the
    /// old lease unusable while preserving idempotency and event history.
    pub fn restore(snapshot: FleetSnapshot) -> Result<Self, FleetError> {
        if snapshot.format_version != FLEET_SNAPSHOT_VERSION {
            return Err(FleetError::InvalidSnapshot("unsupported format version"));
        }
        for (id, run) in &snapshot.runs {
            if id != &run.spec.run_id {
                return Err(FleetError::InvalidSnapshot("run map key mismatch"));
            }
        }
        for (key, id) in &snapshot.idempotency {
            let Some(run) = snapshot.runs.get(id) else {
                return Err(FleetError::InvalidSnapshot(
                    "idempotency points to missing run",
                ));
            };
            if key != &run.spec.idempotency_key {
                return Err(FleetError::InvalidSnapshot("idempotency key mismatch"));
            }
        }
        let mut queue_seen = HashSet::new();
        for id in &snapshot.queue {
            if !queue_seen.insert(id) {
                return Err(FleetError::InvalidSnapshot("duplicate queue entry"));
            }
            let Some(run) = snapshot.runs.get(id) else {
                return Err(FleetError::InvalidSnapshot("queue points to missing run"));
            };
            if run.status != RunStatus::Queued {
                return Err(FleetError::InvalidSnapshot("queue contains non-queued run"));
            }
        }
        if snapshot.sequence < snapshot.events.last().map_or(0, |event| event.sequence) {
            return Err(FleetError::InvalidSnapshot(
                "event sequence is ahead of cursor",
            ));
        }

        let mut scheduler = Self {
            quotas: snapshot.quotas,
            nodes: snapshot.nodes,
            runs: snapshot.runs,
            idempotency: snapshot.idempotency,
            queue: snapshot.queue,
            events: snapshot.events,
            sequence: snapshot.sequence,
            last_tenant: snapshot.last_tenant,
        };

        // No process-owned lease survives a restart. Clear node accounting and
        // fence every in-flight run before exposing the restored scheduler.
        let node_ids = scheduler.nodes.keys().cloned().collect::<Vec<_>>();
        for node_id in node_ids {
            if let Some(node) = scheduler.nodes.get_mut(&node_id) {
                node.active_runs = 0;
                node.reserved_memory_mib = 0;
                node.queue_len = 0;
                node.draining = true;
            }
        }
        let owned = scheduler
            .runs
            .values()
            .filter(|run| run.node_id.is_some() && !run.status.terminal())
            .map(|run| run.spec.run_id.clone())
            .collect::<Vec<_>>();
        for id in owned {
            let old = scheduler.runs.get(&id).expect("owned run").clone();
            let node_id = old.node_id.clone();
            if let Some(run) = scheduler.runs.get_mut(&id) {
                run.status = RunStatus::Queued;
                run.node_id = None;
                run.lease_epoch = run.lease_epoch.saturating_add(1);
                run.attempt = run.attempt.saturating_add(1);
                run.error_code = Some("HOST_RESTART".to_owned());
                run.finished_seq = None;
            }
            scheduler.emit(
                FleetEventKind::RunInterrupted,
                scheduler.runs.get(&id).cloned(),
                node_id,
            );
            scheduler.emit(
                FleetEventKind::RunQueued,
                scheduler.runs.get(&id).cloned(),
                None,
            );
            scheduler.queue.push_back(id);
        }
        Ok(scheduler)
    }
    pub fn run(&self, id: &str) -> Option<&RunRecord> {
        self.runs.get(id)
    }
    pub fn get_run(&self, id: &str) -> Option<&RunRecord> {
        self.run(id)
    }
    pub fn list_runs(&self) -> impl Iterator<Item = &RunRecord> {
        self.runs.values()
    }
    pub fn node(&self, id: &str) -> Option<&NodeRecord> {
        self.nodes.get(id)
    }
    pub fn events_since(&self, sequence: u64) -> impl Iterator<Item = &FleetEvent> {
        self.events.iter().filter(move |e| e.sequence > sequence)
    }

    /// Read a bounded event page for a transport or durable projection.
    ///
    /// Filtering happens before the page is returned, and a tenant filter is
    /// mandatory for multi-tenant consumers. Sequence numbers remain global,
    /// which lets a receiver persist one cursor while preventing events from a
    /// different tenant from entering its projection.
    pub fn event_page(
        &self,
        after: u64,
        limit: usize,
        tenant_id: Option<&str>,
    ) -> Result<FleetEventPage, FleetError> {
        if after > self.sequence || !(1..=1_000).contains(&limit) {
            return Err(FleetError::InvalidEventCursor);
        }
        let mut selected = self
            .events
            .iter()
            .filter(|event| {
                event.sequence > after && tenant_id.is_none_or(|tenant| event.tenant_id == tenant)
            })
            .take(limit + 1)
            .cloned()
            .collect::<Vec<_>>();
        let has_more = selected.len() > limit;
        if has_more {
            selected.pop();
        }
        let next_cursor = selected.last().map_or(after, |event| event.sequence);
        Ok(FleetEventPage {
            after,
            next_cursor,
            events: selected,
            has_more,
        })
    }
    pub fn queued_runs(&self) -> impl Iterator<Item = &RunRecord> {
        self.queue.iter().filter_map(|id| self.runs.get(id))
    }

    /// Admit as many queued runs as current node and quota capacity permits.
    /// Creation calls this automatically, while hosts can call it after a
    /// heartbeat, completion or resource watermark change.
    pub fn admit_pending(&mut self) {
        self.dispatch();
    }

    pub fn register_node(&mut self, registration: NodeRegistration) -> Result<(), FleetError> {
        if registration.node_id.is_empty()
            || registration.kernel_version.is_empty()
            || registration.host_version.is_empty()
        {
            return Err(FleetError::UnknownNode);
        }
        let id = registration.node_id.clone();
        if let Some(existing) = self.nodes.get(&id)
            && (!existing.draining || existing.active_runs > 0)
        {
            return Err(FleetError::DuplicateNode);
        }
        let now = registration.now_ms;
        self.nodes.insert(
            id.clone(),
            NodeRecord {
                registration,
                active_runs: 0,
                reserved_memory_mib: 0,
                queue_len: 0,
                draining: false,
                last_heartbeat_ms: now,
            },
        );
        self.emit(FleetEventKind::NodeRegistered, None, Some(id));
        Ok(())
    }

    pub fn heartbeat(&mut self, heartbeat: NodeHeartbeat) -> Result<(), FleetError> {
        let node = self
            .nodes
            .get_mut(&heartbeat.node_id)
            .ok_or(FleetError::UnknownNode)?;
        if heartbeat.now_ms < node.last_heartbeat_ms {
            return Err(FleetError::InvalidHeartbeat);
        }
        if heartbeat.active_runs > node.registration.capacity.max_active_runs {
            return Err(FleetError::InvalidHeartbeat);
        }
        node.last_heartbeat_ms = heartbeat.now_ms;
        node.active_runs = heartbeat.active_runs;
        node.queue_len = heartbeat.queue_len;
        node.draining = heartbeat.draining;
        self.emit(FleetEventKind::NodeHeartbeat, None, Some(heartbeat.node_id));
        Ok(())
    }

    pub fn drain_node(&mut self, node_id: &str) -> Result<Vec<RunId>, FleetError> {
        let node = self.nodes.get_mut(node_id).ok_or(FleetError::UnknownNode)?;
        node.draining = true;
        let affected = self
            .runs
            .values()
            .filter(|r| r.node_id.as_deref() == Some(node_id) && !r.status.terminal())
            .map(|r| r.spec.run_id.clone())
            .collect::<Vec<_>>();
        for id in &affected {
            self.emit(
                FleetEventKind::NodeDraining,
                self.runs.get(id).cloned(),
                Some(node_id.to_owned()),
            );
        }
        Ok(affected)
    }

    pub fn create_run(&mut self, spec: RunSpec) -> Result<RunRecord, FleetError> {
        if let Some(existing_id) = self.idempotency.get(&spec.idempotency_key) {
            let existing = self.runs.get(existing_id).ok_or(FleetError::UnknownRun)?;
            if existing.spec == spec {
                return Ok(existing.clone());
            }
            return Err(FleetError::IdempotencyConflict);
        }
        if self.runs.contains_key(&spec.run_id) {
            return Err(FleetError::DuplicateRun);
        }
        if let Some(parent_id) = &spec.parent_run_id {
            let parent = self.runs.get(parent_id).ok_or(FleetError::UnknownParent)?;
            if parent.status.terminal() {
                return Err(FleetError::ParentTerminal);
            }
            if parent.spec.tenant_id != spec.tenant_id
                || parent.spec.root_run_id != spec.root_run_id
            {
                return Err(FleetError::RevisionMismatch);
            }
            if parent.children.len() as u32 >= self.quotas.parent_max_children
                || parent.children.len() as u32 >= parent.spec.budget.max_child_runs
            {
                return Err(FleetError::ParentChildrenExceeded);
            }
            if spec.depth != parent.spec.depth.saturating_add(1)
                || spec.depth > parent.spec.budget.max_depth
            {
                return Err(FleetError::ParentDepthExceeded);
            }
            if !parent
                .spec
                .budget
                .can_delegate_from(&parent.child_budget_reserved, &spec.budget)
            {
                return Err(FleetError::BudgetExceeded);
            }
        } else if spec.depth != 0 || spec.root_run_id != spec.run_id {
            return Err(FleetError::RevisionMismatch);
        }
        let lane_id = format!("lane-{}", spec.run_id);
        let record = RunRecord {
            lane: LaneIdentity {
                lane_id,
                run_id: spec.run_id.clone(),
                session_id: spec.session_id.clone(),
                kind: spec.lane_kind.clone(),
            },
            spec: spec.clone(),
            status: RunStatus::Created,
            node_id: None,
            lease_epoch: 0,
            attempt: 0,
            result_ref: None,
            error_code: None,
            usage: ResourceUsage::default(),
            child_budget_reserved: ResourceUsage::default(),
            created_seq: self.next_sequence(),
            started_seq: None,
            finished_seq: None,
            children: Vec::new(),
        };
        self.idempotency
            .insert(spec.idempotency_key.clone(), spec.run_id.clone());
        self.runs.insert(spec.run_id.clone(), record);
        if let Some(parent_id) = spec.parent_run_id {
            self.runs
                .get_mut(&parent_id)
                .expect("validated parent")
                .children
                .push(spec.run_id.clone());
            self.runs
                .get_mut(&parent_id)
                .expect("validated parent")
                .child_budget_reserved
                .reserve_budget(&spec.budget);
            self.emit(
                FleetEventKind::RunSpawned,
                self.runs.get(&spec.run_id).cloned(),
                None,
            );
        }
        self.emit(
            FleetEventKind::RunCreated,
            self.runs.get(&spec.run_id).cloned(),
            None,
        );
        self.transition(&spec.run_id, RunStatus::Queued)?;
        self.queue.push_back(spec.run_id.clone());
        self.dispatch();
        Ok(self.runs.get(&spec.run_id).expect("inserted").clone())
    }

    pub fn start(&mut self, lease: &RunLease) -> Result<(), FleetError> {
        let run = self.authorize(lease)?;
        let next = if run.status == RunStatus::Admitted {
            RunStatus::Starting
        } else {
            return Err(FleetError::InvalidTransition {
                from: run.status.clone(),
                to: RunStatus::Starting,
            });
        };
        self.transition(&lease.run_id, next)?;
        self.transition(&lease.run_id, RunStatus::Active)?;
        if let Some(run) = self.runs.get_mut(&lease.run_id) {
            run.started_seq = Some(self.sequence);
        }
        Ok(())
    }

    pub fn wait(&mut self, lease: &RunLease) -> Result<(), FleetError> {
        self.authorize(lease)?;
        self.transition(&lease.run_id, RunStatus::Waiting)
    }
    pub fn resume(&mut self, lease: &RunLease) -> Result<(), FleetError> {
        self.authorize(lease)?;
        self.transition(&lease.run_id, RunStatus::Active)
    }

    pub fn cancel(&mut self, run_id: &str, revision: u64) -> Result<Vec<RunId>, FleetError> {
        let record = self.runs.get(run_id).ok_or(FleetError::UnknownRun)?.clone();
        if record.spec.revision != revision {
            return Err(FleetError::RevisionMismatch);
        }
        if record.status.terminal() {
            return Ok(Vec::new());
        }
        self.queue.retain(|queued| queued != run_id);
        self.transition(run_id, RunStatus::Cancelled)?;
        let finished_seq = self.next_sequence();
        if record.node_id.is_some() {
            self.release(&record);
        }
        if let Some(run) = self.runs.get_mut(run_id) {
            run.node_id = None;
            run.finished_seq = Some(finished_seq);
        }
        let children = record
            .children
            .into_iter()
            .filter(|id| self.runs.get(id).is_some_and(|r| !r.status.terminal()))
            .collect::<Vec<_>>();
        for child in &children {
            let child_revision = self
                .runs
                .get(child)
                .map(|run| run.spec.revision)
                .ok_or(FleetError::UnknownRun)?;
            self.cancel(child, child_revision)?;
        }
        self.dispatch();
        Ok(children)
    }

    pub fn complete(
        &mut self,
        lease: &RunLease,
        result_ref: Option<String>,
    ) -> Result<(), FleetError> {
        self.finish(lease, RunStatus::Completed, result_ref, None)
    }
    pub fn fail(&mut self, lease: &RunLease, error_code: String) -> Result<(), FleetError> {
        self.finish(lease, RunStatus::Failed, None, Some(error_code))
    }
    pub fn interrupt(&mut self, lease: &RunLease, error_code: String) -> Result<(), FleetError> {
        self.finish(lease, RunStatus::Interrupted, None, Some(error_code))
    }

    pub fn reassign(&mut self, run_id: &str, revision: u64) -> Result<RunRecord, FleetError> {
        let run = self.runs.get(run_id).ok_or(FleetError::UnknownRun)?.clone();
        if run.spec.revision != revision {
            return Err(FleetError::RevisionMismatch);
        }
        if !matches!(run.status, RunStatus::Interrupted | RunStatus::Failed) {
            return Err(FleetError::InvalidTransition {
                from: run.status,
                to: RunStatus::Queued,
            });
        }
        self.release(&run);
        let r = self.runs.get_mut(run_id).expect("known");
        r.status = RunStatus::Queued;
        r.node_id = None;
        r.attempt = r.attempt.saturating_add(1);
        r.lease_epoch = r.lease_epoch.saturating_add(1);
        r.error_code = None;
        r.finished_seq = None;
        self.queue.push_back(run_id.to_owned());
        self.emit(
            FleetEventKind::RunReassigned,
            self.runs.get(run_id).cloned(),
            None,
        );
        self.dispatch();
        Ok(self.runs.get(run_id).expect("known").clone())
    }

    pub fn consume(&mut self, lease: &RunLease, delta: ResourceUsage) -> Result<(), FleetError> {
        self.authorize(lease)?;
        let run = self.runs.get_mut(&lease.run_id).expect("authorized");
        run.usage.cpu_ms = run.usage.cpu_ms.saturating_add(delta.cpu_ms);
        run.usage.memory_mib = run.usage.memory_mib.max(delta.memory_mib);
        run.usage.pids = run.usage.pids.max(delta.pids);
        run.usage.file_bytes = run.usage.file_bytes.saturating_add(delta.file_bytes);
        run.usage.file_count = run.usage.file_count.saturating_add(delta.file_count);
        run.usage.network_bytes = run.usage.network_bytes.saturating_add(delta.network_bytes);
        run.usage.tool_slots = run.usage.tool_slots.max(delta.tool_slots);
        let exceeded = run.usage.exceeds(&run.spec.budget);
        let warning = !exceeded
            && (run.usage.cpu_ms.saturating_mul(100) / run.spec.budget.cpu_ms.max(1) >= 80
                || run.usage.file_bytes.saturating_mul(100) / run.spec.budget.file_bytes.max(1)
                    >= 80
                || run.usage.file_count.saturating_mul(100) / run.spec.budget.file_count.max(1)
                    >= 80);
        self.emit(
            FleetEventKind::BudgetConsumed,
            self.runs.get(&lease.run_id).cloned(),
            None,
        );
        if exceeded {
            self.emit(
                FleetEventKind::ResourceExceeded,
                self.runs.get(&lease.run_id).cloned(),
                None,
            );
            // Resource enforcement is a lifecycle decision. Once a worker
            // reports usage beyond its immutable budget, fence the lease and
            // release its node slot so the run cannot keep executing after
            // the error has been observed.
            self.finish(
                lease,
                RunStatus::Interrupted,
                None,
                Some("RESOURCE_LIMIT_EXCEEDED".to_owned()),
            )?;
            return Err(FleetError::QuotaExceeded("resource_budget"));
        }
        if warning {
            self.emit(
                FleetEventKind::ResourceWarning,
                self.runs.get(&lease.run_id).cloned(),
                None,
            );
        }
        Ok(())
    }

    pub fn join(
        &mut self,
        parent_run_id: &str,
        strategy: JoinStrategy,
    ) -> Result<JoinResult, FleetError> {
        let parent = self.runs.get(parent_run_id).ok_or(FleetError::UnknownRun)?;
        let children = parent
            .children
            .iter()
            .filter_map(|id| self.runs.get(id))
            .collect::<Vec<_>>();
        let completed = children
            .iter()
            .filter(|r| r.status == RunStatus::Completed)
            .collect::<Vec<_>>();
        let failed = children
            .iter()
            .filter(|r| r.status == RunStatus::Failed || r.status == RunStatus::Interrupted)
            .map(|r| r.spec.run_id.clone())
            .collect::<Vec<_>>();
        let cancelled = children
            .iter()
            .filter(|r| r.status == RunStatus::Cancelled)
            .map(|r| r.spec.run_id.clone())
            .collect::<Vec<_>>();
        let all_terminal = children.iter().all(|r| r.status.terminal());
        let status = match strategy {
            JoinStrategy::AnySuccess if !completed.is_empty() => JoinStatus::Completed,
            JoinStrategy::AnySuccess if all_terminal => JoinStatus::Failed,
            JoinStrategy::CollectSuccess if all_terminal => JoinStatus::Completed,
            JoinStrategy::FailFast if !failed.is_empty() => JoinStatus::Failed,
            JoinStrategy::All if all_terminal && failed.is_empty() && cancelled.is_empty() => {
                JoinStatus::Completed
            }
            JoinStrategy::All if all_terminal && !cancelled.is_empty() && failed.is_empty() => {
                JoinStatus::Cancelled
            }
            JoinStrategy::All if all_terminal => JoinStatus::Failed,
            _ => JoinStatus::Pending,
        };
        let partial = matches!(strategy, JoinStrategy::CollectSuccess)
            && (!failed.is_empty() || !cancelled.is_empty());
        let unconfirmed = children.iter().any(|r| r.status == RunStatus::Interrupted);
        let result = JoinResult {
            status,
            result_refs: completed
                .iter()
                .filter_map(|r| r.result_ref.clone())
                .collect(),
            failed_runs: failed,
            cancelled_runs: cancelled,
            partial,
            unconfirmed,
        };
        if !matches!(result.status, JoinStatus::Pending) {
            self.emit(
                FleetEventKind::RunJoined,
                Some(parent.clone()),
                parent.node_id.clone(),
            );
        }
        Ok(result)
    }

    pub fn recover_lost_nodes(&mut self, now_ms: u64, heartbeat_timeout_ms: u64) -> Vec<RunId> {
        let lost = self
            .nodes
            .values()
            .filter(|n| {
                !n.draining && now_ms.saturating_sub(n.last_heartbeat_ms) > heartbeat_timeout_ms
            })
            .map(|n| n.registration.node_id.clone())
            .collect::<HashSet<_>>();
        let affected = self
            .runs
            .values()
            .filter(|r| {
                r.node_id.as_ref().is_some_and(|n| lost.contains(n)) && !r.status.terminal()
            })
            .map(|r| r.spec.run_id.clone())
            .collect::<Vec<_>>();
        for id in &affected {
            let run = self.runs.get(id).expect("known").clone();
            let lease = RunLease {
                run_id: id.clone(),
                node_id: run.node_id.clone().expect("node"),
                epoch: run.lease_epoch,
                revision: run.spec.revision,
            };
            let _ = self.interrupt(&lease, "NODE_LOST".to_owned());
        }
        for node in lost {
            if let Some(n) = self.nodes.get_mut(&node) {
                n.draining = true;
            }
            self.emit(FleetEventKind::NodeLost, None, Some(node));
        }
        affected
    }

    fn dispatch(&mut self) {
        while let Some(index) = self.pick_queued() {
            let run_id = self.queue.remove(index).expect("index");
            let run = self.runs.get(&run_id).expect("queued").clone();
            let Some(node_id) = self.pick_node(&run) else {
                self.queue.push_front(run_id);
                break;
            };
            let node = self.nodes.get_mut(&node_id).expect("selected");
            node.active_runs += 1;
            node.reserved_memory_mib = node
                .reserved_memory_mib
                .saturating_add(run.spec.budget.memory_mib);
            let record = self.runs.get_mut(&run_id).expect("queued");
            record.status = RunStatus::Admitted;
            record.node_id = Some(node_id.clone());
            record.lease_epoch = record.lease_epoch.saturating_add(1);
            record.attempt = record.attempt.saturating_add(1);
            self.last_tenant = Some(run.spec.tenant_id.clone());
            self.emit(
                FleetEventKind::RunAdmitted,
                self.runs.get(&run_id).cloned(),
                Some(node_id),
            );
        }
    }

    fn pick_queued(&self) -> Option<usize> {
        let mut best: Option<(usize, u8)> = None;
        for (index, id) in self.queue.iter().enumerate() {
            if let Some(run) = self.runs.get(id)
                && run.status == RunStatus::Queued
                && self.quotas_available(run)
                && self.nodes.values().any(|n| self.node_eligible(n, run))
                && best.is_none_or(|(_, p)| run.spec.priority > p)
            {
                best = Some((index, run.spec.priority));
            }
        }
        if let Some(last) = &self.last_tenant {
            let alternate = self.queue.iter().enumerate().find(|(_, id)| {
                self.runs.get(*id).is_some_and(|run| {
                    run.status == RunStatus::Queued
                        && &run.spec.tenant_id != last
                        && self.quotas_available(run)
                        && self
                            .nodes
                            .values()
                            .any(|node| self.node_eligible(node, run))
                })
            });
            if let Some((index, _)) = alternate {
                return Some(index);
            }
        }
        best.map(|(i, _)| i)
    }

    fn quotas_available(&self, run: &RunRecord) -> bool {
        let active = self
            .runs
            .values()
            .filter(|r| {
                matches!(
                    r.status,
                    RunStatus::Admitted
                        | RunStatus::Starting
                        | RunStatus::Active
                        | RunStatus::Waiting
                )
            })
            .collect::<Vec<_>>();
        let count = |predicate: &dyn Fn(&RunRecord) -> bool| {
            active.iter().filter(|r| predicate(r)).count() as u32
        };
        count(&|r| r.spec.tenant_id == run.spec.tenant_id) < self.quotas.tenant_max_active
            && count(&|r| r.spec.user_id == run.spec.user_id) < self.quotas.user_max_active
            && count(&|r| r.spec.bot_id == run.spec.bot_id) < self.quotas.bot_max_active
            && (!matches!(run.spec.lane_kind, LaneKind::ForegroundChat)
                || count(&|r| {
                    r.spec.session_id == run.spec.session_id
                        && matches!(r.spec.lane_kind, LaneKind::ForegroundChat)
                }) < self.quotas.session_max_active)
            && count(&|r| r.spec.harness_id == run.spec.harness_id) < self.quotas.harness_max_active
            && (!run.spec.workspace_write
                || run.spec.workspace_ref.as_ref().is_none_or(|w| {
                    count(&|r| r.spec.workspace_ref.as_ref() == Some(w) && r.spec.workspace_write)
                        < self.quotas.workspace_max_writers
                }))
    }

    fn node_eligible(&self, node: &NodeRecord, run: &RunRecord) -> bool {
        !node.draining
            && node.active_runs
                < node
                    .registration
                    .capacity
                    .max_active_runs
                    .min(self.quotas.node_max_active)
            && node
                .reserved_memory_mib
                .saturating_add(run.spec.budget.memory_mib)
                <= node.registration.capacity.memory_mib
            && node
                .registration
                .harnesses
                .iter()
                .any(|h| h == &run.spec.harness_id)
    }

    fn pick_node(&self, run: &RunRecord) -> Option<NodeId> {
        self.nodes
            .values()
            .filter(|n| self.node_eligible(n, run))
            .min_by_key(|n| (n.active_runs, n.queue_len, n.registration.node_id.clone()))
            .map(|n| n.registration.node_id.clone())
    }

    fn authorize(&self, lease: &RunLease) -> Result<&RunRecord, FleetError> {
        let run = self.runs.get(&lease.run_id).ok_or(FleetError::UnknownRun)?;
        if run.spec.revision != lease.revision {
            return Err(FleetError::RevisionMismatch);
        }
        if run.node_id.as_deref() != Some(lease.node_id.as_str()) || run.lease_epoch != lease.epoch
        {
            return Err(FleetError::StaleLease);
        }
        Ok(run)
    }

    fn finish(
        &mut self,
        lease: &RunLease,
        status: RunStatus,
        result_ref: Option<String>,
        error_code: Option<String>,
    ) -> Result<(), FleetError> {
        self.authorize(lease)?;
        let leased_run = self.runs.get(&lease.run_id).expect("authorized").clone();
        let from = self
            .runs
            .get(&lease.run_id)
            .expect("authorized")
            .status
            .clone();
        if !from.can_transition_to(&status) {
            return Err(FleetError::InvalidTransition { from, to: status });
        }
        self.release(&leased_run);
        let finished_seq = self.next_sequence();
        let run = self.runs.get_mut(&lease.run_id).expect("authorized");
        run.status = status.clone();
        run.result_ref = result_ref;
        run.error_code = error_code;
        run.finished_seq = Some(finished_seq);
        run.node_id = None;
        let kind = match status {
            RunStatus::Completed => FleetEventKind::RunCompleted,
            RunStatus::Failed => FleetEventKind::RunFailed,
            RunStatus::Cancelled => FleetEventKind::RunCancelled,
            RunStatus::Interrupted => FleetEventKind::RunInterrupted,
            _ => unreachable!(),
        };
        self.emit(kind, self.runs.get(&lease.run_id).cloned(), None);
        self.dispatch();
        Ok(())
    }

    fn release(&mut self, run: &RunRecord) {
        if let Some(node_id) = &run.node_id
            && let Some(node) = self.nodes.get_mut(node_id)
        {
            node.active_runs = node.active_runs.saturating_sub(1);
            node.reserved_memory_mib = node
                .reserved_memory_mib
                .saturating_sub(run.spec.budget.memory_mib);
        }
    }

    fn transition(&mut self, id: &str, to: RunStatus) -> Result<(), FleetError> {
        let run = self.runs.get(id).ok_or(FleetError::UnknownRun)?;
        let from = run.status.clone();
        if from == to {
            return Ok(());
        }
        if !from.can_transition_to(&to) {
            return Err(FleetError::InvalidTransition { from, to });
        }
        let event = match to {
            RunStatus::Queued => FleetEventKind::RunQueued,
            RunStatus::Starting | RunStatus::Active => FleetEventKind::RunStarted,
            RunStatus::Waiting => FleetEventKind::RunWaiting,
            RunStatus::Cancelled => FleetEventKind::RunCancelled,
            _ => return Ok(()),
        };
        self.runs.get_mut(id).expect("known").status = to;
        self.emit(event, self.runs.get(id).cloned(), None);
        Ok(())
    }

    fn next_sequence(&mut self) -> u64 {
        self.sequence = self.sequence.saturating_add(1);
        self.sequence
    }
    fn emit(&mut self, kind: FleetEventKind, run: Option<RunRecord>, node_id: Option<NodeId>) {
        let sequence = self.next_sequence();
        let (tenant_id, bot_id, task_id, run_id, lane_id, root_run_id, revision) = run
            .as_ref()
            .map(|r| {
                (
                    r.spec.tenant_id.clone(),
                    r.spec.bot_id.clone(),
                    r.spec.task_id.clone(),
                    Some(r.spec.run_id.clone()),
                    Some(r.lane.lane_id.clone()),
                    Some(r.spec.root_run_id.clone()),
                    r.spec.revision,
                )
            })
            .unwrap_or_else(|| {
                (
                    String::new(),
                    String::new(),
                    String::new(),
                    None,
                    None,
                    None,
                    0,
                )
            });
        self.events.push(FleetEvent {
            sequence,
            kind,
            tenant_id,
            bot_id,
            task_id,
            run_id,
            lane_id,
            root_run_id,
            revision,
            node_id,
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn scheduler() -> FleetScheduler {
        FleetScheduler::new(FleetQuotas {
            tenant_max_active: 2,
            user_max_active: 8,
            bot_max_active: 2,
            session_max_active: 1,
            harness_max_active: 2,
            workspace_max_writers: 1,
            parent_max_children: 3,
            node_max_active: 2,
        })
    }
    fn node() -> NodeRegistration {
        NodeRegistration {
            node_id: "node-a".into(),
            kernel_version: "0.9".into(),
            host_version: "0.9".into(),
            harnesses: vec!["codex".into(), "dsh".into()],
            capacity: NodeCapacity {
                max_active_runs: 2,
                memory_mib: 4096,
            },
            now_ms: 0,
        }
    }
    fn spec(id: &str, tenant: &str) -> RunSpec {
        RunSpec {
            run_id: id.into(),
            idempotency_key: format!("key-{id}"),
            tenant_id: tenant.into(),
            user_id: format!("user-{tenant}"),
            bot_id: "bot".into(),
            task_id: format!("task-{id}"),
            session_id: format!("session-{id}"),
            harness_id: "codex".into(),
            workspace_ref: None,
            workspace_write: false,
            parent_run_id: None,
            root_run_id: id.into(),
            context_snapshot_id: format!("ctx-{id}"),
            runtime_revision: "rev-a".into(),
            revision: 1,
            priority: 1,
            lane_kind: LaneKind::BackgroundTask,
            budget: ResourceBudget::default(),
            depth: 0,
        }
    }
    fn lease(s: &FleetScheduler, id: &str) -> RunLease {
        let r = s.run(id).unwrap();
        RunLease {
            run_id: id.into(),
            node_id: r.node_id.clone().unwrap(),
            epoch: r.lease_epoch,
            revision: r.spec.revision,
        }
    }
    #[test]
    fn idempotent_create_returns_same_run() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        let a = s.create_run(spec("r1", "t1")).unwrap();
        let b = s.create_run(spec("r1", "t1")).unwrap();
        assert_eq!(a, b);
        assert_eq!(s.events.len(), 4);
    }
    #[test]
    fn stale_lease_cannot_finish_new_attempt() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        s.create_run(spec("r1", "t1")).unwrap();
        let old = lease(&s, "r1");
        s.start(&old).unwrap();
        s.interrupt(&old, "crash".into()).unwrap();
        s.reassign("r1", 1).unwrap();
        assert_eq!(s.complete(&old, None), Err(FleetError::StaleLease));
    }
    #[test]
    fn parent_children_join_and_budget_are_fenced() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        let parent = s.create_run(spec("p", "t1")).unwrap();
        let mut child = spec("c", "t1");
        child.parent_run_id = Some("p".into());
        child.root_run_id = "p".into();
        child.depth = 1;
        child.budget.cpu_ms = 1;
        s.create_run(child).unwrap();
        let mut bad = spec("bad", "t1");
        bad.parent_run_id = Some("p".into());
        bad.root_run_id = "p".into();
        bad.depth = 1;
        bad.budget.cpu_ms = 100_000;
        assert_eq!(s.create_run(bad), Err(FleetError::BudgetExceeded));
        let l = lease(&s, "c");
        s.start(&l).unwrap();
        s.complete(&l, Some("result-c".into())).unwrap();
        let joined = s.join("p", JoinStrategy::All).unwrap();
        assert_eq!(joined.status, JoinStatus::Completed);
        assert_eq!(joined.result_refs, ["result-c"]);
        assert_eq!(parent.children.len(), 0);
    }
    #[test]
    fn fairness_skips_last_tenant_when_capacity_returns() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        s.create_run(spec("a1", "a")).unwrap();
        let mut b = spec("b1", "b");
        b.session_id = "s-b".into();
        s.create_run(b).unwrap();
        let mut a2 = spec("a2", "a");
        a2.session_id = "s-a2".into();
        s.create_run(a2).unwrap();
        let b_lease = lease(&s, "b1");
        s.start(&b_lease).unwrap();
        s.complete(&b_lease, None).unwrap();
        let admitted = s.run("a2").unwrap().status == RunStatus::Admitted;
        assert!(admitted);
    }
    #[test]
    fn lost_node_interrupts_and_fences() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        s.create_run(spec("r1", "t1")).unwrap();
        let l = lease(&s, "r1");
        s.start(&l).unwrap();
        let affected = s.recover_lost_nodes(10_001, 10_000);
        assert_eq!(affected, ["r1"]);
        assert_eq!(s.run("r1").unwrap().status, RunStatus::Interrupted);
        let mut replacement = node();
        replacement.now_ms = 10_001;
        s.register_node(replacement).unwrap();
    }
    #[test]
    fn workspace_writers_do_not_overlap() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        let mut a = spec("a", "t1");
        a.workspace_ref = Some("repo".into());
        a.workspace_write = true;
        s.create_run(a).unwrap();
        let mut b = spec("b", "t1");
        b.workspace_ref = Some("repo".into());
        b.workspace_write = true;
        s.create_run(b).unwrap();
        assert_eq!(s.run("b").unwrap().status, RunStatus::Queued);
    }
    #[test]
    fn cancelling_admitted_run_releases_node_capacity() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        s.create_run(spec("r1", "t1")).unwrap();
        assert_eq!(s.node("node-a").unwrap().active_runs, 1);
        s.cancel("r1", 1).unwrap();
        assert_eq!(s.run("r1").unwrap().status, RunStatus::Cancelled);
        assert_eq!(s.run("r1").unwrap().node_id, None);
        assert_eq!(s.node("node-a").unwrap().active_runs, 0);
    }
    #[test]
    fn cancelling_queued_run_cannot_be_admitted_later() {
        let mut s = scheduler();
        let mut single = node();
        single.capacity.max_active_runs = 1;
        s.register_node(single).unwrap();
        s.create_run(spec("r1", "t1")).unwrap();
        let mut queued = spec("r2", "t1");
        queued.session_id = "s2".into();
        s.create_run(queued).unwrap();
        assert_eq!(s.run("r2").unwrap().status, RunStatus::Queued);
        s.cancel("r2", 1).unwrap();
        let first = lease(&s, "r1");
        s.start(&first).unwrap();
        s.complete(&first, None).unwrap();
        s.admit_pending();
        assert_eq!(s.run("r2").unwrap().status, RunStatus::Cancelled);
    }
    #[test]
    fn parent_cancel_cascades_and_releases_child_lanes() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        s.create_run(spec("parent", "t1")).unwrap();
        let mut child = spec("child", "t1");
        child.parent_run_id = Some("parent".into());
        child.root_run_id = "parent".into();
        child.depth = 1;
        child.budget.cpu_ms = 1;
        s.create_run(child).unwrap();
        assert_eq!(s.node("node-a").unwrap().active_runs, 2);
        let cancelled = s.cancel("parent", 1).unwrap();
        assert_eq!(cancelled, ["child"]);
        assert_eq!(s.node("node-a").unwrap().active_runs, 0);
        assert_eq!(s.run("child").unwrap().status, RunStatus::Cancelled);
    }
    #[test]
    fn duplicate_node_registration_is_rejected() {
        let mut s = scheduler();
        s.register_node(node()).unwrap();
        assert_eq!(s.register_node(node()), Err(FleetError::DuplicateNode));
    }

    #[test]
    fn one_hundred_scheduler_runs_cancel_without_capacity_leaks() {
        let mut s = FleetScheduler::new(FleetQuotas {
            tenant_max_active: 200,
            user_max_active: 200,
            bot_max_active: 200,
            session_max_active: 200,
            harness_max_active: 200,
            workspace_max_writers: 1,
            parent_max_children: 8,
            node_max_active: 100,
        });
        s.register_node(NodeRegistration {
            node_id: "stress-node".into(),
            kernel_version: "0.9".into(),
            host_version: "0.9".into(),
            harnesses: vec!["codex".into()],
            capacity: NodeCapacity {
                max_active_runs: 100,
                memory_mib: 200 * 1024,
            },
            now_ms: 1,
        })
        .unwrap();

        for i in 0..100 {
            let mut run = spec(&format!("stress-{i}"), "tenant-stress");
            run.session_id = format!("session-stress-{i}");
            s.create_run(run).unwrap();
        }
        assert_eq!(s.node("stress-node").unwrap().active_runs, 100);
        for i in 0..100 {
            s.cancel(&format!("stress-{i}"), 1).unwrap();
        }
        assert_eq!(s.node("stress-node").unwrap().active_runs, 0);
        assert_eq!(s.queued_runs().count(), 0);
        assert!(s.list_runs().all(|run| run.status == RunStatus::Cancelled));
    }
}

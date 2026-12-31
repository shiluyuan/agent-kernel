//! Durable, product-neutral Run and Lane registry.
//!
//! The runtime supervisor owns physical workers and channels. This registry
//! owns the logical execution identity that products use to correlate a Bot,
//! Task, Run and Lane. It deliberately stores only bounded identifiers and
//! resource declarations. Prompts, credentials and tool payloads stay in the
//! product host.

use crate::{store::SqliteStore, store::id};
use anyhow::{Context, Result, ensure};
use rusqlite::{OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BUDGET_BYTES: usize = 16 * 1024;
const MAX_EVENT_BYTES: usize = agent_kernel::protocol::FRAME_LIMIT;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum LaneKind {
    ForegroundChat,
    BackgroundTask,
    SubAgent,
    WorkflowStep,
    Approval,
}

impl LaneKind {
    fn as_str(&self) -> &'static str {
        match self {
            Self::ForegroundChat => "foregroundChat",
            Self::BackgroundTask => "backgroundTask",
            Self::SubAgent => "subAgent",
            Self::WorkflowStep => "workflowStep",
            Self::Approval => "approval",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        match value {
            "foregroundChat" | "foreground-chat" => Ok(Self::ForegroundChat),
            "backgroundTask" | "background-task" => Ok(Self::BackgroundTask),
            "subAgent" | "sub-agent" => Ok(Self::SubAgent),
            "workflowStep" | "workflow-step" => Ok(Self::WorkflowStep),
            "approval" => Ok(Self::Approval),
            _ => anyhow::bail!("INVALID_LANE_KIND"),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RunState {
    Created,
    Admitted,
    Starting,
    Active,
    Waiting,
    Paused,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Closed,
}

impl RunState {
    fn as_str(&self) -> &'static str {
        match self {
            Self::Created => "created",
            Self::Admitted => "admitted",
            Self::Starting => "starting",
            Self::Active => "active",
            Self::Waiting => "waiting",
            Self::Paused => "paused",
            Self::Completed => "completed",
            Self::Failed => "failed",
            Self::Cancelled => "cancelled",
            Self::Interrupted => "interrupted",
            Self::Closed => "closed",
        }
    }

    fn parse(value: &str) -> Result<Self> {
        match value {
            "created" => Ok(Self::Created),
            "admitted" => Ok(Self::Admitted),
            "starting" => Ok(Self::Starting),
            "active" => Ok(Self::Active),
            "waiting" => Ok(Self::Waiting),
            "paused" => Ok(Self::Paused),
            "completed" => Ok(Self::Completed),
            "failed" => Ok(Self::Failed),
            "cancelled" => Ok(Self::Cancelled),
            "interrupted" => Ok(Self::Interrupted),
            "closed" => Ok(Self::Closed),
            _ => anyhow::bail!("INVALID_RUN_STATE"),
        }
    }
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunCreate {
    pub run_id: String,
    pub idempotency_key: String,
    pub tenant_id: String,
    pub bot_id: String,
    pub bot_revision: String,
    pub session_id: String,
    pub task_id: String,
    #[serde(default)]
    pub lane_id: Option<String>,
    #[serde(default)]
    pub lane_kind: Option<String>,
    #[serde(default)]
    pub parent_run_id: Option<String>,
    #[serde(default)]
    pub root_run_id: Option<String>,
    #[serde(default)]
    pub context_snapshot_id: Option<String>,
    #[serde(default)]
    pub workspace_ref: Option<String>,
    #[serde(default)]
    pub policy_ref: Option<String>,
    pub harness_id: String,
    #[serde(default)]
    pub model_ref: Option<String>,
    pub runtime_revision: String,
    #[serde(default = "default_attempt")]
    pub attempt: u32,
    #[serde(default)]
    pub resource_budget: Value,
}

fn default_attempt() -> u32 {
    1
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunTransition {
    pub run_id: String,
    #[serde(default)]
    pub runtime_revision: Option<String>,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Refresh the lease of an admitted Run without changing its state.
///
/// Heartbeats are deliberately separate from `run.start` and terminal
/// transitions. A product host can keep a long-running model call alive while
/// the Rust registry remains the only writer of the lifecycle timestamp and
/// revision fence.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunHeartbeat {
    pub run_id: String,
    pub runtime_revision: String,
}

/// Complete a Run with a validated terminal status. The status vocabulary is
/// intentionally small so product adapters cannot invent a second state
/// machine in JavaScript.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunFinish {
    pub run_id: String,
    pub runtime_revision: String,
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunList {
    #[serde(default)]
    pub tenant_id: Option<String>,
    #[serde(default)]
    pub bot_id: Option<String>,
    #[serde(default)]
    pub session_id: Option<String>,
    #[serde(default)]
    pub parent_run_id: Option<String>,
    #[serde(default)]
    pub limit: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RunJoin {
    pub parent_run_id: String,
    #[serde(default = "default_join_strategy")]
    pub strategy: String,
}

fn default_join_strategy() -> String {
    "all".to_owned()
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct JoinResult {
    pub status: String,
    pub completed: Vec<String>,
    pub failed: Vec<String>,
    pub cancelled: Vec<String>,
    pub pending: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextSnapshotCreate {
    pub snapshot_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    #[serde(default)]
    pub parent_snapshot_id: Option<String>,
    pub digest: String,
    #[serde(default)]
    pub revision: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextSnapshotFork {
    pub source_snapshot_id: String,
    pub snapshot_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    #[serde(default)]
    pub digest: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextSnapshotMerge {
    pub parent_snapshot_id: String,
    pub child_snapshot_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub expected_revision: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextSnapshotReconcile {
    pub snapshot_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub expected_revision: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextSnapshotRecord {
    pub snapshot_id: String,
    pub run_id: String,
    pub parent_snapshot_id: Option<String>,
    pub revision: u64,
    pub state: String,
    pub digest: String,
    pub created_ms: u64,
    pub updated_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLeaseAcquire {
    pub lease_id: String,
    pub workspace_ref: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub mode: String,
    pub ttl_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceLeaseRelease {
    pub lease_id: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub generation: u64,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceLeaseRecord {
    pub lease_id: String,
    pub workspace_ref: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub mode: String,
    pub generation: u64,
    pub expires_ms: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaneBind {
    pub run_id: String,
    pub lane_id: String,
    #[serde(default)]
    pub lane_kind: Option<String>,
    #[serde(default)]
    pub runtime_revision: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaneEventNext {
    pub lane_id: String,
    pub runtime_revision: String,
    #[serde(default)]
    pub after: u64,
    #[serde(default = "default_event_limit")]
    pub limit: u32,
}

fn default_event_limit() -> u32 {
    1
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaneEventAck {
    pub lane_id: String,
    pub runtime_revision: String,
    pub sequence: u64,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaneEventAppend {
    pub lane_id: String,
    pub runtime_revision: String,
    pub payload: Value,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaneClose {
    pub lane_id: String,
    pub runtime_revision: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LaneEvent {
    pub lane_id: String,
    pub sequence: u64,
    pub payload: Value,
    pub acknowledged: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunRecord {
    pub run_id: String,
    pub lane_id: String,
    pub lane_kind: LaneKind,
    pub tenant_id: String,
    pub bot_id: String,
    pub bot_revision: String,
    pub session_id: String,
    pub task_id: String,
    pub parent_run_id: Option<String>,
    pub root_run_id: String,
    pub context_snapshot_id: Option<String>,
    pub workspace_ref: Option<String>,
    pub policy_ref: Option<String>,
    pub harness_id: String,
    pub model_ref: Option<String>,
    pub runtime_revision: String,
    pub attempt: u32,
    pub state: RunState,
    pub resource_budget: Value,
    pub reason: Option<String>,
    pub created_ms: u64,
    pub updated_ms: u64,
}

#[derive(Clone)]
pub struct RunRegistry {
    store: SqliteStore,
}

impl RunRegistry {
    pub async fn open(store: SqliteStore) -> Result<Self> {
        store
            .write(true, |db, _| {
                db.execute_batch(
                    "CREATE TABLE IF NOT EXISTS ak_kernel_v1_runs (
                        run_id TEXT PRIMARY KEY,
                        idempotency_key TEXT NOT NULL UNIQUE,
                        tenant_id TEXT NOT NULL,
                        bot_id TEXT NOT NULL,
                        bot_revision TEXT NOT NULL,
                        session_id TEXT NOT NULL,
                        task_id TEXT NOT NULL,
                        lane_id TEXT NOT NULL UNIQUE,
                        lane_kind TEXT NOT NULL,
                        parent_run_id TEXT,
                        root_run_id TEXT NOT NULL,
                        context_snapshot_id TEXT,
                        workspace_ref TEXT,
                        policy_ref TEXT,
                        harness_id TEXT NOT NULL,
                        model_ref TEXT,
                        runtime_revision TEXT NOT NULL,
                        attempt INTEGER NOT NULL,
                        state TEXT NOT NULL,
                        resource_budget TEXT NOT NULL,
                        reason TEXT,
                        created_ms INTEGER NOT NULL,
                        updated_ms INTEGER NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_runs_tenant ON ak_kernel_v1_runs(tenant_id, state);
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_runs_parent ON ak_kernel_v1_runs(parent_run_id, state);
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_runs_session ON ak_kernel_v1_runs(session_id, state);
                    CREATE TABLE IF NOT EXISTS ak_kernel_v1_lanes (
                        lane_id TEXT PRIMARY KEY,
                        run_id TEXT NOT NULL UNIQUE,
                        next_sequence INTEGER NOT NULL DEFAULT 0,
                        closed INTEGER NOT NULL DEFAULT 0
                    );
                    CREATE TABLE IF NOT EXISTS ak_kernel_v1_lane_events (
                        lane_id TEXT NOT NULL,
                        sequence INTEGER NOT NULL,
                        payload TEXT NOT NULL,
                        acknowledged INTEGER NOT NULL DEFAULT 0,
                        PRIMARY KEY(lane_id, sequence)
                    );
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_lane_events_pending ON ak_kernel_v1_lane_events(lane_id, acknowledged, sequence);
                    CREATE TABLE IF NOT EXISTS ak_kernel_v1_context_snapshots (
                        snapshot_id TEXT PRIMARY KEY,
                        run_id TEXT NOT NULL,
                        parent_snapshot_id TEXT,
                        revision INTEGER NOT NULL,
                        state TEXT NOT NULL,
                        digest TEXT NOT NULL,
                        created_ms INTEGER NOT NULL,
                        updated_ms INTEGER NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_context_snapshots_run ON ak_kernel_v1_context_snapshots(run_id, revision);
                    CREATE TABLE IF NOT EXISTS ak_kernel_v1_workspace_leases (
                        lease_id TEXT PRIMARY KEY,
                        workspace_ref TEXT NOT NULL,
                        run_id TEXT NOT NULL,
                        runtime_revision TEXT NOT NULL,
                        mode TEXT NOT NULL,
                        generation INTEGER NOT NULL,
                        expires_ms INTEGER NOT NULL,
                        created_ms INTEGER NOT NULL,
                        updated_ms INTEGER NOT NULL
                    );
                    CREATE INDEX IF NOT EXISTS ak_kernel_v1_workspace_leases_active ON ak_kernel_v1_workspace_leases(workspace_ref, expires_ms);
                    ",
                )?;
                Ok(())
            })
            .await?;
        // A Host process owns the runtime database. Anything left in an
        // in-flight state after opening it belongs to a previous process and
        // must be fenced before new workers can use the same run identity.
        let now = now_ms();
        store
            .write(true, move |db, _| {
                db.execute(
                    "UPDATE ak_kernel_v1_lanes SET closed=1 WHERE run_id IN (SELECT run_id FROM ak_kernel_v1_runs WHERE state IN ('starting','active','waiting','paused'))",
                    [],
                )?;
                db.execute(
                    "UPDATE ak_kernel_v1_runs SET state='interrupted',reason='HOST_RESTART',updated_ms=? WHERE state IN ('starting','active','waiting','paused')",
                    [now],
                )?;
                Ok(())
            })
            .await?;
        Ok(Self { store })
    }

    pub async fn create(&self, input: RunCreate) -> Result<(RunRecord, bool)> {
        validate_create(&input)?;
        let lane_id = input
            .lane_id
            .clone()
            .unwrap_or_else(|| input.run_id.clone());
        let lane_kind = LaneKind::parse(input.lane_kind.as_deref().unwrap_or("foregroundChat"))?;
        let root = input
            .root_run_id
            .clone()
            .unwrap_or_else(|| input.run_id.clone());
        let budget = if input.resource_budget.is_null() {
            json!({})
        } else {
            input.resource_budget.clone()
        };
        let budget_text = serde_json::to_string(&budget)?;
        let now = now_ms();
        let existing = self.store.write(false, {
            let input = input.clone();
            let lane_id = lane_id.clone();
            let root = root.clone();
            let budget_text = budget_text.clone();
            move |db, _| {
                if let Some(row) = db
                    .query_row("SELECT * FROM ak_kernel_v1_runs WHERE idempotency_key=?", [&input.idempotency_key], decode_row)
                    .optional()?
                {
                    ensure!(same_create(&row, &input, &lane_id, lane_kind.as_str(), &root, &budget_text), "REQUEST_CONFLICT");
                    return Ok((row, false));
                }
                if let Some(row) = db
                    .query_row("SELECT * FROM ak_kernel_v1_runs WHERE run_id=?", [&input.run_id], decode_row)
                    .optional()?
                {
                    ensure!(same_create(&row, &input, &lane_id, lane_kind.as_str(), &root, &budget_text), "REQUEST_CONFLICT");
                    return Ok((row, false));
                }
                if let Some(parent_id) = &input.parent_run_id {
                    let parent = db
                        .query_row("SELECT * FROM ak_kernel_v1_runs WHERE run_id=?", [parent_id], decode_row)
                        .optional()?
                        .context("RUN_PARENT_NOT_FOUND")?;
                    ensure!(parent.tenant_id == input.tenant_id, "RUN_TENANT_MISMATCH");
                    ensure!(parent.root_run_id == root, "RUN_ROOT_MISMATCH");
                    ensure!(!matches!(parent.state, RunState::Completed | RunState::Failed | RunState::Cancelled | RunState::Interrupted | RunState::Closed), "RUN_PARENT_TERMINAL");
                    let max_children = parent
                        .resource_budget
                        .get("maxChildRuns")
                        .and_then(Value::as_u64)
                        .unwrap_or(64);
                    let child_count: u64 = db.query_row(
                        "SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE parent_run_id=?",
                        [parent_id],
                        |row| row.get(0),
                    )?;
                    ensure!(child_count < max_children, "RUN_CHILD_QUOTA");
                }
                db.execute(
                    "INSERT INTO ak_kernel_v1_runs(run_id,idempotency_key,tenant_id,bot_id,bot_revision,session_id,task_id,lane_id,lane_kind,parent_run_id,root_run_id,context_snapshot_id,workspace_ref,policy_ref,harness_id,model_ref,runtime_revision,attempt,state,resource_budget,created_ms,updated_ms)
                     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?, 'created',?,?,?)",
                    params![input.run_id, input.idempotency_key, input.tenant_id, input.bot_id, input.bot_revision,
                        input.session_id, input.task_id, lane_id, lane_kind.as_str(), input.parent_run_id,
                        root, input.context_snapshot_id, input.workspace_ref, input.policy_ref, input.harness_id,
                        input.model_ref, input.runtime_revision, input.attempt, budget_text, now, now],
                )?;
                db.execute(
                    "INSERT INTO ak_kernel_v1_lanes(lane_id,run_id) VALUES(?,?)",
                    params![lane_id, input.run_id],
                )?;
                let row = db.query_row("SELECT * FROM ak_kernel_v1_runs WHERE run_id=?", [&input.run_id], decode_row)?;
                Ok((row, true))
            }
        }).await?;
        Ok((existing.0, existing.1))
    }

    /// Create a child Run using the parent as the source of the root and the
    /// default sub-agent lane. Callers may still provide the complete immutable
    /// identity when they need a different Harness, model or policy revision.
    pub async fn spawn(&self, mut input: RunCreate) -> Result<(RunRecord, bool)> {
        let parent_id = input.parent_run_id.clone().context("RUN_PARENT_REQUIRED")?;
        let parent = self.get(&parent_id).await?;
        ensure!(
            !matches!(
                parent.state,
                RunState::Completed
                    | RunState::Failed
                    | RunState::Cancelled
                    | RunState::Interrupted
                    | RunState::Closed
            ),
            "RUN_PARENT_TERMINAL"
        );
        ensure!(parent.tenant_id == input.tenant_id, "RUN_TENANT_MISMATCH");
        if input.root_run_id.is_none() {
            input.root_run_id = Some(parent.root_run_id);
        }
        if input.lane_kind.is_none() {
            input.lane_kind = Some("subAgent".to_owned());
        }
        self.create(input).await
    }

    pub async fn transition(&self, input: RunTransition, target: RunState) -> Result<RunRecord> {
        if target == RunState::Admitted {
            return self.admit(input).await;
        }
        id(&input.run_id, true)?;
        if let Some(reason) = &input.reason {
            ensure!(!reason.is_empty() && reason.len() <= 2048, "INVALID_INPUT");
        }
        let now = now_ms();
        self.store.write(true, move |db, _| {
            let current = db.query_row("SELECT * FROM ak_kernel_v1_runs WHERE run_id=?", [&input.run_id], decode_row).optional()?.context("RUN_NOT_FOUND")?;
            if let Some(expected) = &input.runtime_revision { ensure!(expected == &current.runtime_revision, "RUNTIME_REVISION_CHANGED"); }
            if current.state == target { return Ok(current); }
            ensure!(can_transition(&current.state, &target), "INVALID_RUN_TRANSITION");
            db.execute("UPDATE ak_kernel_v1_runs SET state=?,reason=?,updated_ms=? WHERE run_id=? AND runtime_revision=?", params![target.as_str(), input.reason, now, input.run_id, current.runtime_revision])?;
            Ok(db.query_row("SELECT * FROM ak_kernel_v1_runs WHERE run_id=?", [&current.run_id], decode_row)? )
        }).await
    }

    /// Refresh a live Run's durable timestamp while enforcing its immutable
    /// runtime revision. Heartbeats are accepted during admission, startup,
    /// active execution and the two wait states. Terminal and merely-created
    /// Runs are rejected so a late timer cannot resurrect a finished Run.
    pub async fn heartbeat(&self, input: RunHeartbeat) -> Result<RunRecord> {
        id(&input.run_id, true)?;
        id(&input.runtime_revision, true)?;
        let now = now_ms();
        self.store
            .write(true, move |db, _| {
                let current = db
                    .query_row(
                        "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                        [&input.run_id],
                        decode_row,
                    )
                    .optional()?
                    .context("RUN_NOT_FOUND")?;
                ensure!(
                    current.runtime_revision == input.runtime_revision,
                    "RUNTIME_REVISION_CHANGED"
                );
                ensure!(
                    matches!(
                        current.state,
                        RunState::Admitted
                            | RunState::Starting
                            | RunState::Active
                            | RunState::Waiting
                            | RunState::Paused
                    ),
                    "RUN_NOT_LIVE"
                );
                db.execute(
                    "UPDATE ak_kernel_v1_runs SET updated_ms=? WHERE run_id=? AND runtime_revision=?",
                    params![now, input.run_id, input.runtime_revision],
                )?;
                db.query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&current.run_id],
                    decode_row,
                )
                .map_err(Into::into)
            })
            .await
    }

    /// Apply a terminal lifecycle result with revision fencing. Replaying the
    /// same terminal result is idempotent through `transition`, while a late
    /// result for a different terminal state is rejected.
    pub async fn finish(&self, input: RunFinish) -> Result<RunRecord> {
        let target = match input.status.trim().to_ascii_lowercase().as_str() {
            "succeeded" | "completed" => RunState::Completed,
            "failed" => RunState::Failed,
            "cancelled" | "canceled" => RunState::Cancelled,
            "interrupted" => RunState::Interrupted,
            _ => anyhow::bail!("INVALID_RUN_STATUS"),
        };
        self.transition(
            RunTransition {
                run_id: input.run_id,
                runtime_revision: Some(input.runtime_revision),
                reason: input.reason,
            },
            target,
        )
        .await
    }

    /// Apply the single-host admission policy before a run becomes visible to
    /// a worker. The Fleet crate applies the same dimensions across nodes.
    /// Keeping this check in the durable Host path prevents direct SDK users
    /// from bypassing tenant, Bot, Harness, Session or workspace limits.
    pub async fn admit(&self, input: RunTransition) -> Result<RunRecord> {
        id(&input.run_id, true)?;
        let runtime_revision = input
            .runtime_revision
            .clone()
            .context("RUNTIME_REVISION_REQUIRED")?;
        let now = now_ms();
        self.store
            .write(true, move |db, _| {
                let current = db
                    .query_row(
                        "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                        [&input.run_id],
                        decode_row,
                    )
                    .optional()?
                    .context("RUN_NOT_FOUND")?;
                ensure!(
                    current.runtime_revision == runtime_revision,
                    "RUNTIME_REVISION_CHANGED"
                );
                if matches!(
                    current.state,
                    RunState::Admitted
                        | RunState::Starting
                        | RunState::Active
                        | RunState::Waiting
                        | RunState::Paused
                ) {
                    return Ok(current);
                }
                ensure!(current.state == RunState::Created, "INVALID_RUN_TRANSITION");
                let active = "('admitted','starting','active','waiting','paused')";
                let count = |sql: &str, value: &str| -> Result<i64, rusqlite::Error> {
                    db.query_row(sql, [value], |row| row.get(0))
                };
                let total: i64 = db.query_row(
                    &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE state IN {active}"),
                    [],
                    |row| row.get(0),
                )?;
                ensure!(total < 1024, "RUN_ADMISSION_LIMIT:max_active_runs");
                ensure!(
                    count(
                        &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE tenant_id=? AND state IN {active}"),
                        &current.tenant_id,
                    )? < 256,
                    "RUN_ADMISSION_LIMIT:max_tenant_active"
                );
                ensure!(
                    count(
                        &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE bot_id=? AND state IN {active}"),
                        &current.bot_id,
                    )? < 128,
                    "RUN_ADMISSION_LIMIT:max_bot_active"
                );
                ensure!(
                    count(
                        &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE harness_id=? AND state IN {active}"),
                        &current.harness_id,
                    )? < 128,
                    "RUN_ADMISSION_LIMIT:max_harness_active"
                );
                if current.lane_kind == LaneKind::ForegroundChat {
                    ensure!(
                        count(
                            &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE session_id=? AND lane_kind='foregroundChat' AND state IN {active}"),
                            &current.session_id,
                        )? < 1,
                        "RUN_ADMISSION_LIMIT:max_session_foreground"
                    );
                }
                let workspace_write = current
                    .resource_budget
                    .get("workspaceWrite")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if workspace_write && let Some(workspace) = &current.workspace_ref {
                    ensure!(
                        count(
                            &format!("SELECT COUNT(*) FROM ak_kernel_v1_runs WHERE workspace_ref=? AND json_extract(resource_budget,'$.workspaceWrite')=1 AND state IN {active}"),
                            workspace,
                        )? < 1,
                        "RUN_ADMISSION_LIMIT:max_workspace_writers"
                    );
                }
                db.execute(
                    "UPDATE ak_kernel_v1_runs SET state='admitted',updated_ms=? WHERE run_id=? AND runtime_revision=? AND state='created'",
                    params![now, input.run_id, runtime_revision],
                )?;
                db.query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&input.run_id],
                    decode_row,
                )
                .map_err(Into::into)
            })
            .await
    }

    /// Start a run through the explicit lifecycle boundary. Keeping the
    /// `Starting` state durable lets recovery distinguish a process that never
    /// acquired a worker from one that was already active.
    pub async fn start(&self, input: RunTransition) -> Result<RunRecord> {
        id(&input.run_id, true)?;
        let now = now_ms();
        self.store.write(true, move |db, _| {
            let current = db
                .query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&input.run_id],
                    decode_row,
                )
                .optional()?
                .context("RUN_NOT_FOUND")?;
            if let Some(expected) = &input.runtime_revision {
                ensure!(expected == &current.runtime_revision, "RUNTIME_REVISION_CHANGED");
            }
            if current.state == RunState::Active {
                return Ok(current);
            }
            ensure!(current.state == RunState::Admitted, "INVALID_RUN_TRANSITION");
            db.execute(
                "UPDATE ak_kernel_v1_runs SET state='starting',reason=?,updated_ms=? WHERE run_id=? AND runtime_revision=?",
                params![input.reason, now, input.run_id, current.runtime_revision],
            )?;
            db.execute(
                "UPDATE ak_kernel_v1_runs SET state='active',reason=?,updated_ms=? WHERE run_id=? AND runtime_revision=? AND state='starting'",
                params![input.reason, now, input.run_id, current.runtime_revision],
            )?;
            db.query_row(
                "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                [&input.run_id],
                decode_row,
            )
            .map_err(Into::into)
        }).await
    }

    /// Mark a run whose worker ownership was lost during restart as
    /// interrupted. Recovery is fenced by the immutable runtime revision and
    /// is idempotent once the run is already interrupted.
    pub async fn recover(&self, input: RunTransition) -> Result<RunRecord> {
        id(&input.run_id, true)?;
        let runtime_revision = input
            .runtime_revision
            .clone()
            .context("RUNTIME_REVISION_REQUIRED")?;
        if let Some(reason) = &input.reason {
            ensure!(!reason.is_empty() && reason.len() <= 2048, "INVALID_INPUT");
        }
        let now = now_ms();
        self.store.write(true, move |db, _| {
            let current = db
                .query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&input.run_id],
                    decode_row,
                )
                .optional()?
                .context("RUN_NOT_FOUND")?;
            ensure!(
                current.runtime_revision == runtime_revision,
                "RUNTIME_REVISION_CHANGED"
            );
            if current.state == RunState::Interrupted {
                return Ok(current);
            }
            ensure!(
                matches!(
                    current.state,
                    RunState::Starting | RunState::Active | RunState::Waiting | RunState::Paused
                ),
                "RUN_NOT_RECOVERABLE"
            );
            db.execute(
                "UPDATE ak_kernel_v1_runs SET state='interrupted',reason=?,updated_ms=? WHERE run_id=? AND runtime_revision=? AND state IN ('starting','active','waiting','paused')",
                params![
                    input.reason.or_else(|| Some("recovered".to_owned())),
                    now,
                    input.run_id,
                    runtime_revision,
                ],
            )?;
            // Fencing recovery also seals the lane. A worker with the old
            // revision may replay already persisted events, but it cannot
            // append a late event after the run is marked interrupted.
            db.execute(
                "UPDATE ak_kernel_v1_lanes SET closed=1 WHERE run_id=?",
                [&input.run_id],
            )?;
            db.query_row(
                "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                [&input.run_id],
                decode_row,
            )
            .map_err(Into::into)
        }).await
    }

    pub async fn get(&self, run_id: &str) -> Result<RunRecord> {
        id(run_id, true)?;
        let run_id = run_id.to_owned();
        self.store
            .read(move |db| {
                db.query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [run_id],
                    decode_row,
                )
                .optional()?
                .context("RUN_NOT_FOUND")
            })
            .await
    }

    pub async fn list(&self, filter: RunList) -> Result<Vec<RunRecord>> {
        let limit = filter.limit.unwrap_or(100).clamp(1, 1000);
        for value in [
            &filter.tenant_id,
            &filter.bot_id,
            &filter.session_id,
            &filter.parent_run_id,
        ]
        .into_iter()
        .flatten()
        {
            id(value, true)?;
        }
        self.store.read(move |db| {
            let mut stmt = db.prepare("SELECT * FROM ak_kernel_v1_runs WHERE (?1 IS NULL OR tenant_id=?1) AND (?2 IS NULL OR bot_id=?2) AND (?3 IS NULL OR session_id=?3) AND (?4 IS NULL OR parent_run_id=?4) ORDER BY created_ms,run_id LIMIT ?5")?;
            let rows = stmt.query_map(params![filter.tenant_id, filter.bot_id, filter.session_id, filter.parent_run_id, limit], decode_row)?;
            rows.collect::<std::result::Result<Vec<_>, _>>().map_err(Into::into)
        }).await
    }

    pub async fn join(&self, input: RunJoin) -> Result<JoinResult> {
        id(&input.parent_run_id, true)?;
        let strategy = input.strategy.to_ascii_lowercase();
        ensure!(
            matches!(
                strategy.as_str(),
                "all" | "anysuccess" | "collectsuccess" | "failfast"
            ),
            "INVALID_JOIN_STRATEGY"
        );
        self.store
            .read(move |db| {
                db.query_row(
                    "SELECT run_id FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&input.parent_run_id],
                    |_row| Ok(()),
                )
                .optional()?
                .context("RUN_NOT_FOUND")?;
                let mut stmt = db.prepare(
                    "SELECT run_id,state FROM ak_kernel_v1_runs WHERE parent_run_id=? ORDER BY created_ms,run_id",
                )?;
                let mut completed = Vec::new();
                let mut failed = Vec::new();
                let mut cancelled = Vec::new();
                let mut pending = Vec::new();
                let mut uncertain = false;
                let rows = stmt.query_map([&input.parent_run_id], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
                })?;
                for row in rows {
                    let (run_id, state) = row?;
                    match state.as_str() {
                        "completed" => completed.push(run_id),
                        "failed" => failed.push(run_id),
                        "cancelled" => cancelled.push(run_id),
                        "interrupted" => {
                            uncertain = true;
                            failed.push(run_id);
                        }
                        _ => pending.push(run_id),
                    }
                }
                let has_pending = !pending.is_empty();
                let status = match strategy.as_str() {
                    "anysuccess" if !completed.is_empty() => "completed",
                    "anysuccess" if !has_pending => "failed",
                    "anysuccess" => "pending",
                    "collectsuccess" if has_pending => "pending",
                    "collectsuccess" if !completed.is_empty() && failed.is_empty() && cancelled.is_empty() => "completed",
                    "collectsuccess" if !completed.is_empty() => "partial",
                    "collectsuccess" => "failed",
                    "failfast" if !failed.is_empty() => "failed",
                    "failfast" if has_pending => "pending",
                    "failfast" => "completed",
                    "all" if has_pending => "pending",
                    "all" if failed.is_empty() && cancelled.is_empty() => "completed",
                    "all" if !completed.is_empty() => "partial",
                    _ => "failed",
                };
                let status = if uncertain && !has_pending && strategy != "anysuccess" {
                    "unconfirmed"
                } else {
                    status
                };
                Ok(JoinResult {
                    status: status.to_owned(),
                    completed,
                    failed,
                    cancelled,
                    pending,
                })
            })
            .await
    }

    pub async fn create_snapshot(
        &self,
        input: ContextSnapshotCreate,
    ) -> Result<ContextSnapshotRecord> {
        validate_snapshot_input(
            &input.snapshot_id,
            &input.run_id,
            &input.runtime_revision,
            &input.digest,
        )?;
        let now = now_ms();
        self.store.write(true, move |db, _| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            let revision = if let Some(parent_id) = &input.parent_snapshot_id {
                let parent = db
                    .query_row(
                        "SELECT run_id,revision FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?",
                        [parent_id],
                        |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?)),
                    )
                    .optional()?
                    .context("SNAPSHOT_PARENT_NOT_FOUND")?;
                ensure!(parent.0 == input.run_id, "SNAPSHOT_PARENT_RUN_MISMATCH");
                parent.1.checked_add(1).context("SNAPSHOT_REVISION_OVERFLOW")?
            } else {
                input
                    .revision
                    .unwrap_or(1)
                    .try_into()
                    .context("SNAPSHOT_REVISION_OVERFLOW")?
            };
            ensure!(revision > 0, "INVALID_SNAPSHOT_REVISION");
            db.execute(
                "INSERT INTO ak_kernel_v1_context_snapshots(snapshot_id,run_id,parent_snapshot_id,revision,state,digest,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?)",
                params![input.snapshot_id, input.run_id, input.parent_snapshot_id, revision, "active", input.digest, now, now],
            )?;
            db.query_row(
                "SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?",
                [&input.snapshot_id],
                decode_snapshot,
            )
            .map_err(Into::into)
        }).await
    }

    pub async fn fork_snapshot(&self, input: ContextSnapshotFork) -> Result<ContextSnapshotRecord> {
        validate_snapshot_input(
            &input.snapshot_id,
            &input.run_id,
            &input.runtime_revision,
            input.digest.as_deref().unwrap_or("inherited"),
        )?;
        let now = now_ms();
        self.store.write(true, move |db, _| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            let source = db
                .query_row(
                    "SELECT run_id,digest FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?",
                    [&input.source_snapshot_id],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .optional()?
                .context("SNAPSHOT_NOT_FOUND")?;
            if source.0 != input.run_id {
                let parent: Option<String> = db
                    .query_row(
                        "SELECT parent_run_id FROM ak_kernel_v1_runs WHERE run_id=?",
                        [&input.run_id],
                        |row| row.get(0),
                    )
                    .optional()?
                    .flatten();
                ensure!(parent.as_deref() == Some(source.0.as_str()), "SNAPSHOT_PARENT_RUN_MISMATCH");
            }
            let digest = input.digest.unwrap_or(source.1);
            db.execute(
                "INSERT INTO ak_kernel_v1_context_snapshots(snapshot_id,run_id,parent_snapshot_id,revision,state,digest,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?)",
                params![input.snapshot_id, input.run_id, input.source_snapshot_id, 1_u64, "active", digest, now, now],
            )?;
            db.query_row(
                "SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?",
                [&input.snapshot_id],
                decode_snapshot,
            )
            .map_err(Into::into)
        }).await
    }

    pub async fn merge_snapshot(
        &self,
        input: ContextSnapshotMerge,
    ) -> Result<ContextSnapshotRecord> {
        id(&input.parent_snapshot_id, true)?;
        id(&input.child_snapshot_id, true)?;
        id(&input.run_id, true)?;
        id(&input.runtime_revision, true)?;
        let now = now_ms();
        self.store.write(true, move |db, _| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            let parent: ContextSnapshotRecord = db
                .query_row("SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?", [&input.parent_snapshot_id], decode_snapshot)
                .optional()?.context("SNAPSHOT_PARENT_NOT_FOUND")?;
            let child: ContextSnapshotRecord = db
                .query_row("SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?", [&input.child_snapshot_id], decode_snapshot)
                .optional()?.context("SNAPSHOT_CHILD_NOT_FOUND")?;
            ensure!(parent.run_id == input.run_id, "SNAPSHOT_PARENT_RUN_MISMATCH");
            ensure!(child.parent_snapshot_id.as_deref() == Some(parent.snapshot_id.as_str()), "SNAPSHOT_RELATION_MISMATCH");
            ensure!(child.state == "active", "SNAPSHOT_ALREADY_MERGED");
            ensure!(parent.revision == input.expected_revision, "SNAPSHOT_REVISION_CHANGED");
            let revision = parent.revision.checked_add(1).context("SNAPSHOT_REVISION_OVERFLOW")?;
            db.execute(
                "UPDATE ak_kernel_v1_context_snapshots SET revision=?,digest=?,updated_ms=? WHERE snapshot_id=? AND revision=?",
                params![revision, child.digest, now, parent.snapshot_id, input.expected_revision],
            )?;
            db.execute(
                "UPDATE ak_kernel_v1_context_snapshots SET state='merged',updated_ms=? WHERE snapshot_id=? AND state='active'",
                params![now, child.snapshot_id],
            )?;
            db.query_row("SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=?", [&parent.snapshot_id], decode_snapshot).map_err(Into::into)
        }).await
    }

    pub async fn reconcile_snapshot(
        &self,
        input: ContextSnapshotReconcile,
    ) -> Result<ContextSnapshotRecord> {
        id(&input.snapshot_id, true)?;
        id(&input.run_id, true)?;
        id(&input.runtime_revision, true)?;
        self.store.read(move |db| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            let snapshot: ContextSnapshotRecord = db
                .query_row("SELECT * FROM ak_kernel_v1_context_snapshots WHERE snapshot_id=? AND run_id=?", params![input.snapshot_id, input.run_id], decode_snapshot)
                .optional()?.context("SNAPSHOT_NOT_FOUND")?;
            ensure!(snapshot.revision == input.expected_revision, "SNAPSHOT_REVISION_CHANGED");
            Ok(snapshot)
        }).await
    }

    pub async fn acquire_workspace_lease(
        &self,
        input: WorkspaceLeaseAcquire,
    ) -> Result<WorkspaceLeaseRecord> {
        validate_workspace_input(
            &input.lease_id,
            &input.workspace_ref,
            &input.run_id,
            &input.runtime_revision,
        )?;
        let mode = parse_workspace_mode(&input.mode)?;
        ensure!(
            (1..=86_400_000).contains(&input.ttl_ms),
            "INVALID_LEASE_TTL"
        );
        let now = now_ms();
        let expires = now.saturating_add(input.ttl_ms.min(i64::MAX as u64) as i64);
        self.store.write(true, move |db, _| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            if let Some(existing) = db.query_row("SELECT * FROM ak_kernel_v1_workspace_leases WHERE lease_id=?", [&input.lease_id], decode_lease).optional()?
                && existing.expires_ms > now as u64 {
                ensure!(existing.run_id == input.run_id && existing.runtime_revision == input.runtime_revision && existing.mode == mode, "LEASE_CONFLICT");
                return Ok(existing);
            }
            let conflict: Option<String> = if mode == "writeExclusive" {
                db.query_row("SELECT lease_id FROM ak_kernel_v1_workspace_leases WHERE workspace_ref=? AND expires_ms>?", params![input.workspace_ref, now], |row| row.get(0)).optional()?
            } else {
                db.query_row("SELECT lease_id FROM ak_kernel_v1_workspace_leases WHERE workspace_ref=? AND mode='writeExclusive' AND expires_ms>?", params![input.workspace_ref, now], |row| row.get(0)).optional()?
            };
            ensure!(conflict.is_none(), "WORKSPACE_LEASE_CONFLICT");
            let generation: i64 = db.query_row("SELECT COALESCE(MAX(generation),0)+1 FROM ak_kernel_v1_workspace_leases WHERE workspace_ref=?", [&input.workspace_ref], |row| row.get(0))?;
            db.execute("DELETE FROM ak_kernel_v1_workspace_leases WHERE lease_id=? AND expires_ms<=?", params![input.lease_id, now])?;
            db.execute("INSERT INTO ak_kernel_v1_workspace_leases(lease_id,workspace_ref,run_id,runtime_revision,mode,generation,expires_ms,created_ms,updated_ms) VALUES(?,?,?,?,?,?,?,?,?)", params![input.lease_id, input.workspace_ref, input.run_id, input.runtime_revision, mode, generation, expires, now, now])?;
            db.query_row("SELECT * FROM ak_kernel_v1_workspace_leases WHERE lease_id=?", [&input.lease_id], decode_lease).map_err(Into::into)
        }).await
    }

    pub async fn release_workspace_lease(
        &self,
        input: WorkspaceLeaseRelease,
    ) -> Result<WorkspaceLeaseRecord> {
        id(&input.lease_id, true)?;
        id(&input.run_id, true)?;
        id(&input.runtime_revision, true)?;
        self.store.write(true, move |db, _| {
            ensure_run_revision(db, &input.run_id, &input.runtime_revision)?;
            let lease: WorkspaceLeaseRecord = db.query_row("SELECT * FROM ak_kernel_v1_workspace_leases WHERE lease_id=? AND run_id=? AND runtime_revision=? AND generation=?", params![input.lease_id, input.run_id, input.runtime_revision, input.generation], decode_lease).optional()?.context("LEASE_NOT_FOUND")?;
            db.execute("UPDATE ak_kernel_v1_workspace_leases SET expires_ms=?,updated_ms=? WHERE lease_id=? AND generation=?", params![now_ms(), now_ms(), lease.lease_id, lease.generation])?;
            Ok(lease)
        }).await
    }

    pub async fn bind_lane(&self, input: LaneBind) -> Result<RunRecord> {
        id(&input.run_id, true)?;
        id(&input.lane_id, true)?;
        self.store
            .write(false, move |db, _| {
                let run = db
                    .query_row(
                        "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                        [&input.run_id],
                        decode_row,
                    )
                    .optional()?
                    .context("RUN_NOT_FOUND")?;
                if let Some(expected) = input.runtime_revision.as_deref() {
                    ensure!(expected == run.runtime_revision, "RUNTIME_REVISION_CHANGED");
                }
                ensure!(run.lane_id == input.lane_id, "LANE_MISMATCH");
                if let Some(kind) = input.lane_kind.as_deref() {
                    ensure!(
                        run.lane_kind == LaneKind::parse(kind)?,
                        "LANE_KIND_MISMATCH"
                    );
                }
                Ok(run)
            })
            .await
    }

    pub async fn append_event(&self, input: LaneEventAppend) -> Result<LaneEvent> {
        id(&input.lane_id, true)?;
        id(&input.runtime_revision, true)?;
        ensure!(
            serde_json::to_vec(&input.payload)?.len() <= MAX_EVENT_BYTES,
            "EVENT_TOO_LARGE"
        );
        let payload = serde_json::to_string(&input.payload)?;
        self.store
            .write(true, move |db, _| {
                let closed: i64 = db
                    .query_row(
                        "SELECT l.closed FROM ak_kernel_v1_lanes l JOIN ak_kernel_v1_runs r ON r.run_id=l.run_id WHERE l.lane_id=? AND r.runtime_revision=?",
                        params![input.lane_id, input.runtime_revision],
                        |row| row.get(0),
                    )
                    .optional()?
                    .context("LANE_NOT_FOUND")?;
                ensure!(closed == 0, "LANE_CLOSED");
                db.execute(
                    "UPDATE ak_kernel_v1_lanes SET next_sequence=next_sequence+1 WHERE lane_id=?",
                    [&input.lane_id],
                )?;
                let sequence: i64 = db.query_row(
                    "SELECT next_sequence FROM ak_kernel_v1_lanes WHERE lane_id=?",
                    [&input.lane_id],
                    |row| row.get(0),
                )?;
                db.execute(
                    "INSERT INTO ak_kernel_v1_lane_events(lane_id,sequence,payload) VALUES(?,?,?)",
                    params![input.lane_id, sequence, payload],
                )?;
                Ok(LaneEvent {
                    lane_id: input.lane_id,
                    sequence: sequence.try_into().unwrap_or_default(),
                    payload: serde_json::from_str(&payload)?,
                    acknowledged: false,
                })
            })
            .await
    }

    pub async fn next_event(&self, input: LaneEventNext) -> Result<Vec<LaneEvent>> {
        id(&input.lane_id, true)?;
        id(&input.runtime_revision, true)?;
        ensure!((1..=100).contains(&input.limit), "INVALID_LIMIT");
        self.store.read(move |db| {
            let mut stmt = db.prepare("SELECT e.lane_id,e.sequence,e.payload,e.acknowledged FROM ak_kernel_v1_lane_events e JOIN ak_kernel_v1_lanes l ON l.lane_id=e.lane_id JOIN ak_kernel_v1_runs r ON r.run_id=l.run_id WHERE e.lane_id=? AND r.runtime_revision=? AND e.sequence>? ORDER BY e.sequence LIMIT ?")?;
            let rows = stmt.query_map(params![input.lane_id, input.runtime_revision, input.after, input.limit], |row| {
                let payload: String = row.get(2)?;
                Ok(LaneEvent { lane_id: row.get(0)?, sequence: row.get::<_, i64>(1)?.try_into().unwrap_or_default(), payload: serde_json::from_str(&payload).map_err(|e| rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))))?, acknowledged: row.get::<_, i64>(3)? != 0 })
            })?;
            rows.collect::<std::result::Result<Vec<_>, _>>().map_err(Into::into)
        }).await
    }

    pub async fn ack_event(&self, input: LaneEventAck) -> Result<LaneEvent> {
        id(&input.lane_id, true)?;
        id(&input.runtime_revision, true)?;
        ensure!(input.sequence > 0, "INVALID_SEQUENCE");
        self.store.write(true, move |db, _| {
            let changed = db.execute("UPDATE ak_kernel_v1_lane_events SET acknowledged=1 WHERE lane_id=? AND sequence<=? AND lane_id IN (SELECT l.lane_id FROM ak_kernel_v1_lanes l JOIN ak_kernel_v1_runs r ON r.run_id=l.run_id WHERE r.runtime_revision=?)", params![input.lane_id, input.sequence, input.runtime_revision])?;
            ensure!(changed > 0, "EVENT_NOT_FOUND");
            let row = db.query_row("SELECT e.lane_id,e.sequence,e.payload,e.acknowledged FROM ak_kernel_v1_lane_events e JOIN ak_kernel_v1_lanes l ON l.lane_id=e.lane_id JOIN ak_kernel_v1_runs r ON r.run_id=l.run_id WHERE e.lane_id=? AND r.runtime_revision=? AND e.sequence=?", params![input.lane_id, input.runtime_revision, input.sequence], |row| {
                let payload: String = row.get(2)?;
                Ok(LaneEvent { lane_id: row.get(0)?, sequence: row.get::<_, i64>(1)?.try_into().unwrap_or_default(), payload: serde_json::from_str(&payload).map_err(|e| rusqlite::Error::FromSqlConversionFailure(2, rusqlite::types::Type::Text, Box::new(std::io::Error::new(std::io::ErrorKind::InvalidData, e.to_string()))))?, acknowledged: row.get::<_, i64>(3)? != 0 })
            })?;
            Ok(row)
        }).await
    }

    pub async fn close_lane(&self, input: LaneClose) -> Result<RunRecord> {
        id(&input.lane_id, true)?;
        id(&input.runtime_revision, true)?;
        self.store
            .write(true, move |db, _| {
                let run_id: String = db
                    .query_row(
                        "SELECT l.run_id FROM ak_kernel_v1_lanes l JOIN ak_kernel_v1_runs r ON r.run_id=l.run_id WHERE l.lane_id=? AND r.runtime_revision=?",
                        params![input.lane_id, input.runtime_revision],
                        |row| row.get(0),
                    )
                    .optional()?
                    .context("LANE_NOT_FOUND")?;
                db.execute(
                    "UPDATE ak_kernel_v1_lanes SET closed=1 WHERE lane_id=?",
                    [&input.lane_id],
                )?;
                db.query_row(
                    "SELECT * FROM ak_kernel_v1_runs WHERE run_id=?",
                    [&run_id],
                    decode_row,
                )
                .map_err(Into::into)
            })
            .await
    }
}

fn validate_create(input: &RunCreate) -> Result<()> {
    for value in [
        &input.run_id,
        &input.idempotency_key,
        &input.tenant_id,
        &input.bot_id,
        &input.bot_revision,
        &input.session_id,
        &input.task_id,
        &input.harness_id,
        &input.runtime_revision,
    ] {
        id(value, true)?;
    }
    for value in [
        &input.lane_id,
        &input.parent_run_id,
        &input.root_run_id,
        &input.context_snapshot_id,
        &input.workspace_ref,
        &input.policy_ref,
        &input.model_ref,
    ]
    .into_iter()
    .flatten()
    {
        id(value, true)?;
    }
    ensure!((1..=1_000_000).contains(&input.attempt), "INVALID_INPUT");
    ensure!(
        serde_json::to_vec(&input.resource_budget)?.len() <= MAX_BUDGET_BYTES,
        "BUDGET_TOO_LARGE"
    );
    if let Some(parent) = &input.parent_run_id {
        ensure!(parent != &input.run_id, "INVALID_RUN_RELATION");
        ensure!(input.root_run_id.is_some(), "RUN_ROOT_REQUIRED");
    }
    Ok(())
}

fn can_transition(from: &RunState, to: &RunState) -> bool {
    matches!(
        (from, to),
        (
            RunState::Created,
            RunState::Admitted | RunState::Cancelled | RunState::Failed
        ) | (
            RunState::Admitted,
            RunState::Starting | RunState::Cancelled | RunState::Failed
        ) | (
            RunState::Starting,
            RunState::Active | RunState::Cancelled | RunState::Failed | RunState::Interrupted,
        ) | (
            RunState::Active,
            RunState::Waiting
                | RunState::Paused
                | RunState::Completed
                | RunState::Failed
                | RunState::Cancelled
                | RunState::Interrupted,
        ) | (
            RunState::Waiting | RunState::Paused,
            RunState::Active | RunState::Cancelled | RunState::Interrupted,
        ) | (
            RunState::Completed | RunState::Failed | RunState::Cancelled | RunState::Interrupted,
            RunState::Closed,
        )
    )
}

fn decode_row(row: &Row<'_>) -> rusqlite::Result<RunRecord> {
    let state: String = row.get("state")?;
    let lane_kind: String = row.get("lane_kind")?;
    let budget: String = row.get("resource_budget")?;
    Ok(RunRecord {
        run_id: row.get("run_id")?,
        lane_id: row.get("lane_id")?,
        lane_kind: LaneKind::parse(&lane_kind).map_err(sql_conversion)?,
        tenant_id: row.get("tenant_id")?,
        bot_id: row.get("bot_id")?,
        bot_revision: row.get("bot_revision")?,
        session_id: row.get("session_id")?,
        task_id: row.get("task_id")?,
        parent_run_id: row.get("parent_run_id")?,
        root_run_id: row.get("root_run_id")?,
        context_snapshot_id: row.get("context_snapshot_id")?,
        workspace_ref: row.get("workspace_ref")?,
        policy_ref: row.get("policy_ref")?,
        harness_id: row.get("harness_id")?,
        model_ref: row.get("model_ref")?,
        runtime_revision: row.get("runtime_revision")?,
        attempt: row.get("attempt")?,
        state: RunState::parse(&state).map_err(sql_conversion)?,
        resource_budget: serde_json::from_str(&budget)
            .map_err(|e| sql_conversion_message(e.to_string()))?,
        reason: row.get("reason")?,
        created_ms: row
            .get::<_, i64>("created_ms")?
            .try_into()
            .unwrap_or_default(),
        updated_ms: row
            .get::<_, i64>("updated_ms")?
            .try_into()
            .unwrap_or_default(),
    })
}

fn decode_snapshot(row: &Row<'_>) -> rusqlite::Result<ContextSnapshotRecord> {
    Ok(ContextSnapshotRecord {
        snapshot_id: row.get("snapshot_id")?,
        run_id: row.get("run_id")?,
        parent_snapshot_id: row.get("parent_snapshot_id")?,
        revision: row
            .get::<_, i64>("revision")?
            .try_into()
            .unwrap_or_default(),
        state: row.get("state")?,
        digest: row.get("digest")?,
        created_ms: row
            .get::<_, i64>("created_ms")?
            .try_into()
            .unwrap_or_default(),
        updated_ms: row
            .get::<_, i64>("updated_ms")?
            .try_into()
            .unwrap_or_default(),
    })
}

fn decode_lease(row: &Row<'_>) -> rusqlite::Result<WorkspaceLeaseRecord> {
    Ok(WorkspaceLeaseRecord {
        lease_id: row.get("lease_id")?,
        workspace_ref: row.get("workspace_ref")?,
        run_id: row.get("run_id")?,
        runtime_revision: row.get("runtime_revision")?,
        mode: row.get("mode")?,
        generation: row
            .get::<_, i64>("generation")?
            .try_into()
            .unwrap_or_default(),
        expires_ms: row
            .get::<_, i64>("expires_ms")?
            .try_into()
            .unwrap_or_default(),
    })
}

fn ensure_run_revision(
    db: &rusqlite::Connection,
    run_id: &str,
    runtime_revision: &str,
) -> Result<()> {
    let current: String = db
        .query_row(
            "SELECT runtime_revision FROM ak_kernel_v1_runs WHERE run_id=?",
            [run_id],
            |row| row.get(0),
        )
        .optional()?
        .context("RUN_NOT_FOUND")?;
    ensure!(current == runtime_revision, "RUNTIME_REVISION_CHANGED");
    Ok(())
}

fn validate_snapshot_input(
    snapshot_id: &str,
    run_id: &str,
    runtime_revision: &str,
    digest: &str,
) -> Result<()> {
    for value in [snapshot_id, run_id, runtime_revision, digest] {
        id(value, true)?;
    }
    Ok(())
}

fn validate_workspace_input(
    lease_id: &str,
    workspace_ref: &str,
    run_id: &str,
    runtime_revision: &str,
) -> Result<()> {
    for value in [lease_id, workspace_ref, run_id, runtime_revision] {
        id(value, true)?;
    }
    Ok(())
}

fn parse_workspace_mode(mode: &str) -> Result<&'static str> {
    match mode {
        "readShared" | "read-shared" | "read_shared" => Ok("readShared"),
        "writeExclusive" | "write-exclusive" | "write_exclusive" => Ok("writeExclusive"),
        _ => anyhow::bail!("INVALID_WORKSPACE_LEASE_MODE"),
    }
}

fn sql_conversion(error: anyhow::Error) -> rusqlite::Error {
    sql_conversion_message(error.to_string())
}

fn sql_conversion_message(message: String) -> rusqlite::Error {
    rusqlite::Error::FromSqlConversionFailure(
        0,
        rusqlite::types::Type::Text,
        Box::new(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            message,
        )),
    )
}

fn same_create(
    row: &RunRecord,
    input: &RunCreate,
    lane_id: &str,
    lane_kind: &str,
    root: &str,
    budget: &str,
) -> bool {
    row.run_id == input.run_id
        && row.lane_id == lane_id
        && row.lane_kind.as_str() == lane_kind
        && row.tenant_id == input.tenant_id
        && row.bot_id == input.bot_id
        && row.bot_revision == input.bot_revision
        && row.session_id == input.session_id
        && row.task_id == input.task_id
        && row.parent_run_id == input.parent_run_id
        && row.root_run_id == root
        && row.context_snapshot_id == input.context_snapshot_id
        && row.workspace_ref == input.workspace_ref
        && row.policy_ref == input.policy_ref
        && row.harness_id == input.harness_id
        && row.model_ref == input.model_ref
        && row.runtime_revision == input.runtime_revision
        && row.attempt == input.attempt
        && serde_json::to_string(&row.resource_budget).ok().as_deref() == Some(budget)
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(i64::MAX as u128) as i64
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create() -> RunCreate {
        RunCreate {
            run_id: "run-1".into(),
            idempotency_key: "idem-1".into(),
            tenant_id: "tenant".into(),
            bot_id: "bot".into(),
            bot_revision: "rev-1".into(),
            session_id: "session".into(),
            task_id: "task".into(),
            lane_id: None,
            lane_kind: None,
            parent_run_id: None,
            root_run_id: None,
            context_snapshot_id: Some("ctx".into()),
            workspace_ref: Some("workspace".into()),
            policy_ref: Some("policy".into()),
            harness_id: "codex".into(),
            model_ref: Some("model".into()),
            runtime_revision: "runtime-1".into(),
            attempt: 1,
            resource_budget: json!({"maxWallTimeMs": 1000}),
        }
    }

    #[tokio::test]
    async fn run_registry_is_idempotent_and_fences_state_transitions() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        let (created, first) = registry.create(create()).await?;
        assert!(first);
        assert_eq!(created.state, RunState::Created);
        let (same, second) = registry.create(create()).await?;
        assert!(!second);
        assert_eq!(same.run_id, created.run_id);
        let admitted = registry
            .transition(
                RunTransition {
                    run_id: "run-1".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: None,
                },
                RunState::Admitted,
            )
            .await?;
        assert_eq!(admitted.state, RunState::Admitted);
        assert_eq!(
            registry
                .transition(
                    RunTransition {
                        run_id: "run-1".into(),
                        runtime_revision: Some("runtime-1".into()),
                        reason: None,
                    },
                    RunState::Admitted,
                )
                .await?
                .state,
            RunState::Admitted
        );
        assert!(
            registry
                .transition(
                    RunTransition {
                        run_id: "run-1".into(),
                        runtime_revision: Some("old".into()),
                        reason: None
                    },
                    RunState::Starting
                )
                .await
                .is_err()
        );
        assert!(
            registry
                .transition(
                    RunTransition {
                        run_id: "run-1".into(),
                        runtime_revision: Some("runtime-1".into()),
                        reason: None
                    },
                    RunState::Completed
                )
                .await
                .is_err()
        );
        let active = registry
            .start(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: None,
                reason: None,
            })
            .await?;
        assert_eq!(active.state, RunState::Active);
        let closed = registry
            .transition(
                RunTransition {
                    run_id: "run-1".into(),
                    runtime_revision: None,
                    reason: Some("done".into()),
                },
                RunState::Completed,
            )
            .await?;
        assert!(matches!(
            closed.state,
            RunState::Completed | RunState::Failed | RunState::Cancelled | RunState::Interrupted
        ));
        Ok(())
    }

    #[tokio::test]
    async fn heartbeat_and_finish_are_revision_fenced_and_idempotent() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        registry.create(create()).await?;
        registry
            .admit(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: None,
            })
            .await?;
        registry
            .start(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: None,
            })
            .await?;

        let heartbeat = registry
            .heartbeat(RunHeartbeat {
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
            })
            .await?;
        assert_eq!(heartbeat.state, RunState::Active);
        assert!(
            registry
                .heartbeat(RunHeartbeat {
                    run_id: "run-1".into(),
                    runtime_revision: "stale".into(),
                })
                .await
                .is_err()
        );

        let finished = registry
            .finish(RunFinish {
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                status: "succeeded".into(),
                reason: Some("model-complete".into()),
            })
            .await?;
        assert_eq!(finished.state, RunState::Completed);
        // A duplicate terminal callback is safe and returns the same state.
        let replay = registry
            .finish(RunFinish {
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                status: "completed".into(),
                reason: Some("late-replay".into()),
            })
            .await?;
        assert_eq!(replay.state, RunState::Completed);
        assert_eq!(replay.reason.as_deref(), Some("model-complete"));
        assert!(
            registry
                .heartbeat(RunHeartbeat {
                    run_id: "run-1".into(),
                    runtime_revision: "runtime-1".into(),
                })
                .await
                .is_err()
        );
        assert!(
            registry
                .finish(RunFinish {
                    run_id: "run-1".into(),
                    runtime_revision: "runtime-1".into(),
                    status: "unknown".into(),
                    reason: None,
                })
                .await
                .is_err()
        );
        Ok(())
    }

    #[tokio::test]
    async fn recovery_is_revision_fenced_and_idempotent() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        registry.create(create()).await?;
        registry
            .transition(
                RunTransition {
                    run_id: "run-1".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: None,
                },
                RunState::Admitted,
            )
            .await?;
        registry
            .start(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: None,
            })
            .await?;
        let recovered = registry
            .recover(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: Some("host-restart".into()),
            })
            .await?;
        assert_eq!(recovered.state, RunState::Interrupted);
        assert_eq!(recovered.reason.as_deref(), Some("host-restart"));
        // Replaying the same recovery request is a no-op.
        let replay = registry
            .recover(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: Some("different-reason".into()),
            })
            .await?;
        assert_eq!(replay.state, RunState::Interrupted);
        assert_eq!(replay.reason.as_deref(), Some("host-restart"));
        let stale = registry
            .recover(RunTransition {
                run_id: "run-1".into(),
                runtime_revision: Some("old-runtime".into()),
                reason: None,
            })
            .await;
        assert!(stale.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn admission_enforces_foreground_session_quota() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        let (first, _) = registry.create(create()).await?;
        let admitted = registry
            .admit(RunTransition {
                run_id: first.run_id.clone(),
                runtime_revision: Some(first.runtime_revision.clone()),
                reason: None,
            })
            .await?;
        assert_eq!(admitted.state, RunState::Admitted);

        let mut second = create();
        second.run_id = "run-foreground-2".into();
        second.idempotency_key = "idem-foreground-2".into();
        let (second, _) = registry.create(second).await?;
        let error = registry
            .admit(RunTransition {
                run_id: second.run_id,
                runtime_revision: Some(second.runtime_revision),
                reason: None,
            })
            .await
            .expect_err("same Session must have one foreground Run");
        assert!(error.to_string().contains("RUN_ADMISSION_LIMIT"));
        Ok(())
    }

    #[tokio::test]
    async fn lane_events_have_independent_sequences_and_ack_fencing() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        let (run, _) = registry.create(create()).await?;
        let bound = registry
            .bind_lane(LaneBind {
                run_id: run.run_id.clone(),
                lane_id: run.lane_id.clone(),
                lane_kind: Some("foregroundChat".into()),
                runtime_revision: Some("runtime-1".into()),
            })
            .await?;
        assert_eq!(bound.lane_id, run.lane_id);
        let first = registry
            .append_event(LaneEventAppend {
                lane_id: run.lane_id.clone(),
                runtime_revision: "runtime-1".into(),
                payload: json!({"type":"delta","text":"a"}),
            })
            .await?;
        let second = registry
            .append_event(LaneEventAppend {
                lane_id: run.lane_id.clone(),
                runtime_revision: "runtime-1".into(),
                payload: json!({"type":"delta","text":"b"}),
            })
            .await?;
        assert_eq!((first.sequence, second.sequence), (1, 2));
        let page = registry
            .next_event(LaneEventNext {
                lane_id: run.lane_id.clone(),
                runtime_revision: "runtime-1".into(),
                after: 0,
                limit: 10,
            })
            .await?;
        assert_eq!(page.len(), 2);
        let ack = registry
            .ack_event(LaneEventAck {
                lane_id: run.lane_id.clone(),
                runtime_revision: "runtime-1".into(),
                sequence: 2,
            })
            .await?;
        assert!(ack.acknowledged);
        registry
            .close_lane(LaneClose {
                lane_id: run.lane_id.clone(),
                runtime_revision: "runtime-1".into(),
            })
            .await?;
        assert!(
            registry
                .append_event(LaneEventAppend {
                    lane_id: run.lane_id,
                    runtime_revision: "runtime-1".into(),
                    payload: json!({"type":"late"}),
                })
                .await
                .is_err()
        );
        Ok(())
    }

    #[tokio::test]
    async fn run_registry_lists_parent_runs_and_rejects_conflicting_retries() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        registry.create(create()).await?;
        let mut child = create();
        child.run_id = "run-2".into();
        child.idempotency_key = "idem-2".into();
        child.parent_run_id = Some("run-1".into());
        child.root_run_id = Some("run-1".into());
        child.lane_kind = Some("subAgent".into());
        registry.create(child).await?;
        let list = registry
            .list(RunList {
                tenant_id: None,
                bot_id: None,
                session_id: None,
                parent_run_id: Some("run-1".into()),
                limit: None,
            })
            .await?;
        assert_eq!(list.len(), 1);
        let mut conflict = create();
        conflict.bot_id = "other".into();
        assert!(registry.create(conflict).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn spawn_infers_root_and_sub_agent_lane_and_join_tracks_terminal_children() -> Result<()>
    {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        registry.create(create()).await?;
        let mut child = create();
        child.run_id = "run-child".into();
        child.idempotency_key = "idem-child".into();
        child.parent_run_id = Some("run-1".into());
        child.root_run_id = None;
        child.lane_kind = None;
        let (child, created) = registry.spawn(child).await?;
        assert!(created);
        assert_eq!(child.root_run_id, "run-1");
        assert_eq!(child.lane_kind, LaneKind::SubAgent);
        assert_eq!(
            registry
                .join(RunJoin {
                    parent_run_id: "run-1".into(),
                    strategy: "all".into(),
                })
                .await?
                .status,
            "pending"
        );
        registry
            .transition(
                RunTransition {
                    run_id: "run-child".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: None,
                },
                RunState::Admitted,
            )
            .await?;
        registry
            .start(RunTransition {
                run_id: "run-child".into(),
                runtime_revision: Some("runtime-1".into()),
                reason: None,
            })
            .await?;
        registry
            .transition(
                RunTransition {
                    run_id: "run-child".into(),
                    runtime_revision: Some("runtime-1".into()),
                    reason: Some("finished".into()),
                },
                RunState::Completed,
            )
            .await?;
        let joined = registry
            .join(RunJoin {
                parent_run_id: "run-1".into(),
                strategy: "all".into(),
            })
            .await?;
        assert_eq!(joined.status, "completed");
        assert_eq!(joined.completed, vec!["run-child"]);
        Ok(())
    }

    #[tokio::test]
    async fn context_snapshots_and_workspace_leases_are_fenced() -> Result<()> {
        let registry = RunRegistry::open(SqliteStore::open(":memory:").await?).await?;
        registry.create(create()).await?;
        let root = registry
            .create_snapshot(ContextSnapshotCreate {
                snapshot_id: "snap-root".into(),
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                parent_snapshot_id: None,
                digest: "digest-1".into(),
                revision: Some(1),
            })
            .await?;
        let mut child_input = create();
        child_input.run_id = "run-snapshot-child".into();
        child_input.idempotency_key = "idem-snapshot-child".into();
        child_input.task_id = "task-snapshot-child".into();
        child_input.parent_run_id = Some("run-1".into());
        child_input.root_run_id = Some("run-1".into());
        let (child, _) = registry.spawn(child_input).await?;
        let fork = registry
            .fork_snapshot(ContextSnapshotFork {
                source_snapshot_id: root.snapshot_id.clone(),
                snapshot_id: "snap-child".into(),
                run_id: child.run_id.clone(),
                runtime_revision: "runtime-1".into(),
                digest: Some("digest-child".into()),
            })
            .await?;
        assert_eq!(fork.parent_snapshot_id.as_deref(), Some("snap-root"));
        let merged = registry
            .merge_snapshot(ContextSnapshotMerge {
                parent_snapshot_id: "snap-root".into(),
                child_snapshot_id: "snap-child".into(),
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                expected_revision: 1,
            })
            .await?;
        assert_eq!(merged.revision, 2);
        assert_eq!(merged.digest, "digest-child");
        assert_eq!(
            registry
                .reconcile_snapshot(ContextSnapshotReconcile {
                    snapshot_id: "snap-root".into(),
                    run_id: "run-1".into(),
                    runtime_revision: "runtime-1".into(),
                    expected_revision: 2,
                })
                .await?
                .state,
            "active"
        );
        let read = registry
            .acquire_workspace_lease(WorkspaceLeaseAcquire {
                lease_id: "lease-read".into(),
                workspace_ref: "workspace".into(),
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                mode: "readShared".into(),
                ttl_ms: 10_000,
            })
            .await?;
        assert!(
            registry
                .acquire_workspace_lease(WorkspaceLeaseAcquire {
                    lease_id: "lease-write".into(),
                    workspace_ref: "workspace".into(),
                    run_id: "run-1".into(),
                    runtime_revision: "runtime-1".into(),
                    mode: "writeExclusive".into(),
                    ttl_ms: 10_000,
                })
                .await
                .is_err()
        );
        registry
            .release_workspace_lease(WorkspaceLeaseRelease {
                lease_id: read.lease_id,
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                generation: read.generation,
            })
            .await?;
        let write = registry
            .acquire_workspace_lease(WorkspaceLeaseAcquire {
                lease_id: "lease-write".into(),
                workspace_ref: "workspace".into(),
                run_id: "run-1".into(),
                runtime_revision: "runtime-1".into(),
                mode: "writeExclusive".into(),
                ttl_ms: 10_000,
            })
            .await?;
        assert!(
            registry
                .release_workspace_lease(WorkspaceLeaseRelease {
                    lease_id: write.lease_id.clone(),
                    run_id: "run-1".into(),
                    runtime_revision: "stale".into(),
                    generation: write.generation,
                })
                .await
                .is_err()
        );
        Ok(())
    }
}

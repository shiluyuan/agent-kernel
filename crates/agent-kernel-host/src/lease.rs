//! Product-neutral execution lease facade.
//!
//! Ark and other products may keep their Job, Bot and artifact records in a
//! separate database.  This service owns the generic execution identity,
//! lease TTL, idempotent begin, heartbeat, terminal fencing and recovery
//! decisions in the Rust Host store.  Product rows are projections keyed by
//! the returned run identity.

use crate::{
    kernel::NativeKernel,
    store::SqliteStore,
    turn::{Claim, Lease},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Arc;
use uuid::Uuid;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseStart {
    #[serde(rename = "ownerId", alias = "owner_id")]
    pub owner_id: String,
    #[serde(rename = "sessionId", alias = "session_id")]
    pub session_id: String,
    #[serde(rename = "runId", alias = "run_id", default)]
    pub run_id: Option<String>,
    #[serde(rename = "requestId", alias = "request_id")]
    pub request_id: String,
    pub intent: Value,
    #[serde(rename = "leaseMs", alias = "lease_ms", default)]
    pub lease_ms: Option<u64>,
    #[serde(default)]
    pub route: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseAdmission {
    pub lease: Lease,
    pub created: bool,
    pub status: String,
    pub cursor: u64,
}

impl From<Claim> for LeaseAdmission {
    fn from(claim: Claim) -> Self {
        Self {
            lease: claim.lease,
            created: claim.created,
            status: claim.status,
            cursor: claim.cursor,
        }
    }
}

/// Rust-owned generic execution lifecycle for a single Host trust domain.
pub struct ExecutionLeaseService {
    kernel: Arc<NativeKernel>,
}

impl ExecutionLeaseService {
    pub fn new(kernel: Arc<NativeKernel>) -> Self {
        Self { kernel }
    }

    pub fn kernel(&self) -> &Arc<NativeKernel> {
        &self.kernel
    }

    pub async fn begin(&self, request: LeaseStart) -> Result<LeaseAdmission> {
        ensure!(!request.owner_id.trim().is_empty(), "INVALID_OWNER");
        ensure!(!request.session_id.trim().is_empty(), "INVALID_SESSION");
        let run_id = request.run_id.unwrap_or_else(|| Uuid::new_v4().to_string());
        let lease = Lease::new(&request.owner_id, &request.session_id, &run_id);
        self.kernel
            .begin_with(
                &lease,
                &request.request_id,
                &request.intent,
                request.lease_ms.unwrap_or(60_000),
                request.route.as_deref(),
            )
            .await
            .map(Into::into)
    }

    pub async fn heartbeat(&self, lease: &Lease) -> Result<()> {
        self.kernel.heartbeat(lease).await
    }

    pub async fn finish(&self, lease: &Lease, status: &str) -> Result<bool> {
        self.kernel.finish(lease, status).await
    }

    pub async fn reject_before_dispatch(&self, lease: &Lease, status: &str) -> Result<bool> {
        self.kernel.reject_before_dispatch(lease, status).await
    }

    pub async fn recover(&self) -> Result<Vec<Lease>> {
        self.kernel.recover().await
    }

    /// Recover only one product/tenant owner when a caller is partitioned.
    /// The store still applies the same TTL and fencing checks as a full
    /// recovery sweep.
    pub async fn recover_scope(&self, owner_id: Option<&str>) -> Result<Vec<Lease>> {
        self.kernel.store().recover_scope(owner_id).await
    }

    /// Build a lease from an externally persisted identity for fencing calls.
    /// The UUID-shaped fields are checked by the underlying store before any
    /// write is accepted.
    pub fn lease(
        &self,
        owner_id: &str,
        session_id: &str,
        run_id: &str,
        execution_id: &str,
        epoch: &str,
    ) -> Lease {
        Lease {
            owner_id: owner_id.to_owned(),
            session_id: session_id.to_owned(),
            run_id: run_id.to_owned(),
            execution_id: execution_id.to_owned(),
            epoch: epoch.to_owned(),
        }
    }
}

/// Construct a service directly from a durable Host store for lightweight
/// adapters and tests.
pub async fn open_lease_service(
    store: SqliteStore,
    max_sessions: usize,
) -> Result<ExecutionLeaseService> {
    let kernel = NativeKernel::open(store, max_sessions).await?;
    Ok(ExecutionLeaseService::new(kernel))
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseError {
    pub code: String,
}

impl LeaseError {
    pub fn from_error(error: &anyhow::Error) -> Self {
        let code = error
            .to_string()
            .split([' ', ':'])
            .next()
            .unwrap_or("HOST_ERROR")
            .to_owned();
        Self { code }
    }
}

pub fn require_lease(value: Option<Lease>) -> Result<Lease> {
    value.context("RUNTIME_UNKNOWN_LEASE")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn begin_heartbeat_finish_and_fence_are_rust_owned() -> Result<()> {
        let service = open_lease_service(SqliteStore::open(":memory:").await?, 4).await?;
        let admission = service
            .begin(LeaseStart {
                owner_id: "ark".into(),
                session_id: "conversation".into(),
                run_id: Some("run-1".into()),
                request_id: "request-1".into(),
                intent: json!({"jobId":"job-1","revision":3}),
                lease_ms: Some(60_000),
                route: Some(
                    "0000000000000000000000000000000000000000000000000000000000000000".into(),
                ),
            })
            .await?;
        assert!(admission.created);
        service.heartbeat(&admission.lease).await?;
        assert!(service.finish(&admission.lease, "succeeded").await?);
        assert!(service.heartbeat(&admission.lease).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn duplicate_begin_is_idempotent_and_conflicting_intent_is_rejected() -> Result<()> {
        let service = open_lease_service(SqliteStore::open(":memory:").await?, 4).await?;
        let request = LeaseStart {
            owner_id: "ark".into(),
            session_id: "conversation".into(),
            run_id: Some("run-2".into()),
            request_id: "request-2".into(),
            intent: json!({"input":"same"}),
            lease_ms: None,
            route: None,
        };
        let first = service.begin(request.clone()).await?;
        let second = service.begin(request.clone()).await?;
        assert!(first.created);
        assert!(!second.created);
        assert_eq!(first.lease.run_id, second.lease.run_id);
        let mut conflict = request;
        conflict.intent = json!({"input":"changed"});
        assert!(service.begin(conflict).await.is_err());
        Ok(())
    }
}

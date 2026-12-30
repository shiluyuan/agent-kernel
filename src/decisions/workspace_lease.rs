//! Workspace read/write lease decisions.
//!
//! Read leases may coexist. A write lease is exclusive and fenced by a
//! monotonically increasing epoch. Product storage performs the actual file or
//! database operation after acquiring the lease.

use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Serialize};

const MAX_ID: usize = 512;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceLeaseMode {
    ReadShared,
    WriteExclusive,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceLeaseState {
    Active,
    Released,
    Expired,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct WorkspaceLeaseRequest {
    pub lease_id: String,
    pub workspace_ref: String,
    pub run_id: String,
    pub runtime_revision: String,
    pub mode: WorkspaceLeaseMode,
    pub expires_at_ms: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct WorkspaceLease {
    pub request: WorkspaceLeaseRequest,
    pub epoch: u64,
    pub state: WorkspaceLeaseState,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum WorkspaceLeaseError {
    InvalidId(&'static str),
    Duplicate,
    Conflict,
    Unknown,
    Fenced,
    AlreadyReleased,
    Expired,
}

impl fmt::Display for WorkspaceLeaseError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId(field) => write!(f, "WORKSPACE_LEASE_INVALID_ID:{field}"),
            Self::Duplicate => f.write_str("WORKSPACE_LEASE_DUPLICATE"),
            Self::Conflict => f.write_str("WORKSPACE_LEASE_CONFLICT"),
            Self::Unknown => f.write_str("WORKSPACE_LEASE_NOT_FOUND"),
            Self::Fenced => f.write_str("WORKSPACE_LEASE_FENCED"),
            Self::AlreadyReleased => f.write_str("WORKSPACE_LEASE_ALREADY_RELEASED"),
            Self::Expired => f.write_str("WORKSPACE_LEASE_EXPIRED"),
        }
    }
}

impl std::error::Error for WorkspaceLeaseError {}

#[derive(Default)]
pub struct WorkspaceLeaseRegistry {
    leases: HashMap<String, WorkspaceLease>,
    next_epoch: HashMap<String, u64>,
}

impl WorkspaceLeaseRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, lease_id: &str) -> Option<&WorkspaceLease> {
        self.leases.get(lease_id)
    }

    pub fn active_for(&self, workspace_ref: &str) -> impl Iterator<Item = &WorkspaceLease> {
        self.leases.values().filter(move |lease| {
            lease.request.workspace_ref == workspace_ref
                && lease.state == WorkspaceLeaseState::Active
        })
    }

    pub fn acquire(
        &mut self,
        request: WorkspaceLeaseRequest,
    ) -> Result<WorkspaceLease, WorkspaceLeaseError> {
        validate_request(&request)?;
        if let Some(existing) = self.leases.get(&request.lease_id) {
            if existing.request == request && existing.state == WorkspaceLeaseState::Active {
                return Ok(existing.clone());
            }
            return Err(WorkspaceLeaseError::Duplicate);
        }
        let conflict = {
            let mut occupied = self.active_for(&request.workspace_ref);
            match request.mode {
                WorkspaceLeaseMode::ReadShared => {
                    occupied.any(|lease| lease.request.mode == WorkspaceLeaseMode::WriteExclusive)
                }
                WorkspaceLeaseMode::WriteExclusive => occupied.next().is_some(),
            }
        };
        if conflict {
            return Err(WorkspaceLeaseError::Conflict);
        }
        let epoch = self
            .next_epoch
            .entry(request.workspace_ref.clone())
            .or_insert(0);
        *epoch = epoch.saturating_add(1);
        let lease = WorkspaceLease {
            request,
            epoch: *epoch,
            state: WorkspaceLeaseState::Active,
        };
        self.leases
            .insert(lease.request.lease_id.clone(), lease.clone());
        Ok(lease)
    }

    pub fn validate(
        &self,
        lease_id: &str,
        run_id: &str,
        runtime_revision: &str,
        epoch: u64,
    ) -> Result<&WorkspaceLease, WorkspaceLeaseError> {
        let lease = self
            .leases
            .get(lease_id)
            .ok_or(WorkspaceLeaseError::Unknown)?;
        if lease.request.run_id != run_id
            || lease.request.runtime_revision != runtime_revision
            || lease.epoch != epoch
        {
            return Err(WorkspaceLeaseError::Fenced);
        }
        match lease.state {
            WorkspaceLeaseState::Active => Ok(lease),
            WorkspaceLeaseState::Released => Err(WorkspaceLeaseError::AlreadyReleased),
            WorkspaceLeaseState::Expired => Err(WorkspaceLeaseError::Expired),
        }
    }

    pub fn release(
        &mut self,
        lease_id: &str,
        run_id: &str,
        runtime_revision: &str,
        epoch: u64,
    ) -> Result<WorkspaceLease, WorkspaceLeaseError> {
        self.validate(lease_id, run_id, runtime_revision, epoch)?;
        let lease = self
            .leases
            .get_mut(lease_id)
            .ok_or(WorkspaceLeaseError::Unknown)?;
        lease.state = WorkspaceLeaseState::Released;
        Ok(lease.clone())
    }

    pub fn recover_expired(&mut self, now_ms: u64) -> Vec<WorkspaceLease> {
        let mut expired = Vec::new();
        for lease in self.leases.values_mut() {
            if lease.state == WorkspaceLeaseState::Active && lease.request.expires_at_ms <= now_ms {
                lease.state = WorkspaceLeaseState::Expired;
                expired.push(lease.clone());
            }
        }
        expired
    }
}

fn validate_request(request: &WorkspaceLeaseRequest) -> Result<(), WorkspaceLeaseError> {
    for (field, value) in [
        ("lease_id", &request.lease_id),
        ("workspace_ref", &request.workspace_ref),
        ("run_id", &request.run_id),
        ("runtime_revision", &request.runtime_revision),
    ] {
        if value.is_empty() || value.len() > MAX_ID {
            return Err(WorkspaceLeaseError::InvalidId(field));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(lease_id: &str, run_id: &str, mode: WorkspaceLeaseMode) -> WorkspaceLeaseRequest {
        WorkspaceLeaseRequest {
            lease_id: lease_id.into(),
            workspace_ref: "workspace".into(),
            run_id: run_id.into(),
            runtime_revision: "rev-1".into(),
            mode,
            expires_at_ms: 100,
        }
    }

    #[test]
    fn shared_readers_coexist_but_writer_is_exclusive() {
        let mut registry = WorkspaceLeaseRegistry::new();
        let first = registry
            .acquire(request("read-1", "run-1", WorkspaceLeaseMode::ReadShared))
            .unwrap();
        registry
            .acquire(request("read-2", "run-2", WorkspaceLeaseMode::ReadShared))
            .unwrap();
        assert_eq!(
            registry.acquire(request(
                "write",
                "run-3",
                WorkspaceLeaseMode::WriteExclusive
            )),
            Err(WorkspaceLeaseError::Conflict)
        );
        registry
            .release("read-1", "run-1", "rev-1", first.epoch)
            .unwrap();
        registry.release("read-2", "run-2", "rev-1", 2).unwrap();
        assert!(
            registry
                .acquire(request(
                    "write",
                    "run-3",
                    WorkspaceLeaseMode::WriteExclusive
                ))
                .is_ok()
        );
    }

    #[test]
    fn fencing_and_expiry_prevent_late_writes() {
        let mut registry = WorkspaceLeaseRegistry::new();
        let lease = registry
            .acquire(request("lease", "run", WorkspaceLeaseMode::WriteExclusive))
            .unwrap();
        assert_eq!(
            registry.validate("lease", "other", "rev-1", lease.epoch),
            Err(WorkspaceLeaseError::Fenced)
        );
        let expired = registry.recover_expired(100);
        assert_eq!(expired.len(), 1);
        assert_eq!(
            registry.validate("lease", "run", "rev-1", lease.epoch),
            Err(WorkspaceLeaseError::Expired)
        );
    }

    #[test]
    fn duplicate_acquire_is_idempotent_only_for_same_request() {
        let mut registry = WorkspaceLeaseRegistry::new();
        let first = registry
            .acquire(request("lease", "run", WorkspaceLeaseMode::WriteExclusive))
            .unwrap();
        assert_eq!(
            registry
                .acquire(request("lease", "run", WorkspaceLeaseMode::WriteExclusive))
                .unwrap(),
            first
        );
        assert_eq!(
            registry.acquire(request(
                "lease",
                "other",
                WorkspaceLeaseMode::WriteExclusive
            )),
            Err(WorkspaceLeaseError::Duplicate)
        );
    }
}

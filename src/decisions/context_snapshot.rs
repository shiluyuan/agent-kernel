//! Immutable Context Snapshot decisions for parent/child Runs.
//!
//! Snapshots are references to product-owned context. The kernel never stores
//! prompts or transcript content. A fork gets its own identity and can only be
//! merged back through an explicit optimistic-concurrency check.

use std::collections::HashMap;
use std::fmt;

use serde::{Deserialize, Serialize};

const MAX_ID: usize = 512;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ContextSnapshotSpec {
    pub snapshot_id: String,
    pub session_id: String,
    pub run_id: String,
    pub parent_snapshot_id: Option<String>,
    pub base_revision: u64,
    pub context_ref: String,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct ContextSnapshot {
    pub spec: ContextSnapshotSpec,
    pub revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
pub struct SnapshotMerge {
    pub child_snapshot_id: String,
    pub target_snapshot_id: String,
    pub base_revision: u64,
    pub applied_revision: u64,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SnapshotReconcile {
    Ready {
        target_revision: u64,
    },
    Conflict {
        expected_revision: u64,
        actual_revision: u64,
    },
    AlreadyMerged(SnapshotMerge),
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SnapshotError {
    InvalidId(&'static str),
    Duplicate,
    Unknown,
    SessionMismatch,
    ParentMismatch,
    RevisionConflict { expected: u64, actual: u64 },
    AlreadyMerged,
}

impl fmt::Display for SnapshotError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::InvalidId(field) => write!(f, "SNAPSHOT_INVALID_ID:{field}"),
            Self::Duplicate => f.write_str("SNAPSHOT_DUPLICATE"),
            Self::Unknown => f.write_str("SNAPSHOT_NOT_FOUND"),
            Self::SessionMismatch => f.write_str("SNAPSHOT_SESSION_MISMATCH"),
            Self::ParentMismatch => f.write_str("SNAPSHOT_PARENT_MISMATCH"),
            Self::RevisionConflict { expected, actual } => {
                write!(f, "SNAPSHOT_REVISION_CONFLICT:{expected}:{actual}")
            }
            Self::AlreadyMerged => f.write_str("SNAPSHOT_ALREADY_MERGED"),
        }
    }
}

impl std::error::Error for SnapshotError {}

#[derive(Default)]
pub struct ContextSnapshotRegistry {
    snapshots: HashMap<String, ContextSnapshot>,
    merges: HashMap<String, SnapshotMerge>,
}

impl ContextSnapshotRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn get(&self, snapshot_id: &str) -> Option<&ContextSnapshot> {
        self.snapshots.get(snapshot_id)
    }

    pub fn create(&mut self, spec: ContextSnapshotSpec) -> Result<ContextSnapshot, SnapshotError> {
        validate_spec(&spec)?;
        if self.snapshots.contains_key(&spec.snapshot_id) {
            return Err(SnapshotError::Duplicate);
        }
        let revision = if let Some(parent_id) = spec.parent_snapshot_id.as_deref() {
            let parent = self
                .snapshots
                .get(parent_id)
                .ok_or(SnapshotError::Unknown)?;
            if parent.spec.session_id != spec.session_id {
                return Err(SnapshotError::SessionMismatch);
            }
            if parent.revision != spec.base_revision {
                return Err(SnapshotError::RevisionConflict {
                    expected: spec.base_revision,
                    actual: parent.revision,
                });
            }
            parent.revision
        } else {
            // A root snapshot starts at revision one. Callers may provide a
            // larger revision when restoring a product-owned context.
            spec.base_revision.max(1)
        };
        let snapshot = ContextSnapshot { spec, revision };
        self.snapshots
            .insert(snapshot.spec.snapshot_id.clone(), snapshot.clone());
        Ok(snapshot)
    }

    pub fn fork(
        &mut self,
        parent_snapshot_id: &str,
        snapshot_id: String,
        run_id: String,
        context_ref: String,
    ) -> Result<ContextSnapshot, SnapshotError> {
        let parent = self
            .snapshots
            .get(parent_snapshot_id)
            .ok_or(SnapshotError::Unknown)?;
        self.create(ContextSnapshotSpec {
            snapshot_id,
            session_id: parent.spec.session_id.clone(),
            run_id,
            parent_snapshot_id: Some(parent_snapshot_id.to_owned()),
            base_revision: parent.revision,
            context_ref,
        })
    }

    pub fn reconcile(
        &self,
        child_snapshot_id: &str,
        target_snapshot_id: &str,
        expected_target_revision: u64,
    ) -> Result<SnapshotReconcile, SnapshotError> {
        if let Some(merge) = self.merges.get(child_snapshot_id) {
            return Ok(SnapshotReconcile::AlreadyMerged(merge.clone()));
        }
        let child = self
            .snapshots
            .get(child_snapshot_id)
            .ok_or(SnapshotError::Unknown)?;
        let target = self
            .snapshots
            .get(target_snapshot_id)
            .ok_or(SnapshotError::Unknown)?;
        if child.spec.parent_snapshot_id.as_deref() != Some(target_snapshot_id)
            || child.spec.session_id != target.spec.session_id
        {
            return Err(SnapshotError::ParentMismatch);
        }
        if target.revision != expected_target_revision {
            return Ok(SnapshotReconcile::Conflict {
                expected_revision: expected_target_revision,
                actual_revision: target.revision,
            });
        }
        if child.spec.base_revision != target.revision {
            return Ok(SnapshotReconcile::Conflict {
                expected_revision: child.spec.base_revision,
                actual_revision: target.revision,
            });
        }
        Ok(SnapshotReconcile::Ready {
            target_revision: target.revision + 1,
        })
    }

    pub fn merge(
        &mut self,
        child_snapshot_id: &str,
        target_snapshot_id: &str,
        expected_target_revision: u64,
    ) -> Result<SnapshotMerge, SnapshotError> {
        if let Some(merge) = self.merges.get(child_snapshot_id) {
            return Err(if merge.target_snapshot_id == target_snapshot_id {
                SnapshotError::AlreadyMerged
            } else {
                SnapshotError::ParentMismatch
            });
        }
        let child = self
            .snapshots
            .get(child_snapshot_id)
            .ok_or(SnapshotError::Unknown)?
            .clone();
        let target = self
            .snapshots
            .get(target_snapshot_id)
            .ok_or(SnapshotError::Unknown)?
            .clone();
        if child.spec.parent_snapshot_id.as_deref() != Some(target_snapshot_id)
            || child.spec.session_id != target.spec.session_id
        {
            return Err(SnapshotError::ParentMismatch);
        }
        if target.revision != expected_target_revision {
            return Err(SnapshotError::RevisionConflict {
                expected: expected_target_revision,
                actual: target.revision,
            });
        }
        if child.spec.base_revision != target.revision {
            return Err(SnapshotError::RevisionConflict {
                expected: child.spec.base_revision,
                actual: target.revision,
            });
        }
        // The target's revision advances without mutating its content. Product
        // storage applies the referenced delta after this decision commits.
        let applied_revision = target.revision.saturating_add(1);
        let merge = SnapshotMerge {
            child_snapshot_id: child_snapshot_id.to_owned(),
            target_snapshot_id: target_snapshot_id.to_owned(),
            base_revision: child.spec.base_revision,
            applied_revision,
        };
        if let Some(target) = self.snapshots.get_mut(target_snapshot_id) {
            target.revision = applied_revision;
        }
        self.merges
            .insert(child_snapshot_id.to_owned(), merge.clone());
        Ok(merge)
    }
}

fn validate_spec(spec: &ContextSnapshotSpec) -> Result<(), SnapshotError> {
    for (field, value) in [
        ("snapshot_id", &spec.snapshot_id),
        ("session_id", &spec.session_id),
        ("run_id", &spec.run_id),
        ("context_ref", &spec.context_ref),
    ] {
        if value.is_empty() || value.len() > MAX_ID {
            return Err(SnapshotError::InvalidId(field));
        }
    }
    if let Some(parent) = &spec.parent_snapshot_id
        && (parent.is_empty() || parent.len() > MAX_ID || parent == &spec.snapshot_id)
    {
        return Err(SnapshotError::InvalidId("parent_snapshot_id"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> ContextSnapshotSpec {
        ContextSnapshotSpec {
            snapshot_id: "ctx-root".into(),
            session_id: "session".into(),
            run_id: "run-root".into(),
            parent_snapshot_id: None,
            base_revision: 0,
            context_ref: "store://root".into(),
        }
    }

    #[test]
    fn fork_and_merge_use_optimistic_revision() {
        let mut registry = ContextSnapshotRegistry::new();
        let parent = registry.create(root()).unwrap();
        let child = registry
            .fork(
                "ctx-root",
                "ctx-child".into(),
                "run-child".into(),
                "store://child".into(),
            )
            .unwrap();
        assert_eq!(child.revision, parent.revision);
        let merge = registry
            .merge("ctx-child", "ctx-root", parent.revision)
            .unwrap();
        assert_eq!(merge.applied_revision, parent.revision + 1);
        assert_eq!(
            registry.get("ctx-root").unwrap().revision,
            parent.revision + 1
        );
        assert_eq!(
            registry
                .reconcile("ctx-child", "ctx-root", parent.revision)
                .unwrap(),
            SnapshotReconcile::AlreadyMerged(merge)
        );
    }

    #[test]
    fn stale_merge_is_a_conflict_and_does_not_mutate() {
        let mut registry = ContextSnapshotRegistry::new();
        let parent = registry.create(root()).unwrap();
        registry
            .fork("ctx-root", "one".into(), "r1".into(), "ref1".into())
            .unwrap();
        registry
            .fork("ctx-root", "two".into(), "r2".into(), "ref2".into())
            .unwrap();
        registry.merge("one", "ctx-root", parent.revision).unwrap();
        let err = registry
            .merge("two", "ctx-root", parent.revision + 1)
            .unwrap_err();
        assert!(matches!(err, SnapshotError::RevisionConflict { .. }));
    }

    #[test]
    fn fork_cannot_cross_sessions() {
        let mut registry = ContextSnapshotRegistry::new();
        registry.create(root()).unwrap();
        let err = registry
            .create(ContextSnapshotSpec {
                snapshot_id: "foreign".into(),
                session_id: "other".into(),
                run_id: "r".into(),
                parent_snapshot_id: Some("ctx-root".into()),
                base_revision: 1,
                context_ref: "ref".into(),
            })
            .unwrap_err();
        assert_eq!(err, SnapshotError::SessionMismatch);
    }
}

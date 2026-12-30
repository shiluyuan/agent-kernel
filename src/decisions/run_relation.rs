//! Parent/child Run relation checks.

use serde::{Deserialize, Serialize};

use super::run_state::RunStatus;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JoinStrategy {
    All,
    AnySuccess,
    CollectSuccess,
    FailFast,
}

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum JoinStatus {
    #[default]
    Pending,
    Completed,
    Failed,
    Partial,
    Unconfirmed,
}

#[derive(Clone, Debug, Default, Eq, PartialEq, Serialize)]
pub struct JoinResult {
    pub status: JoinStatus,
    pub completed: Vec<String>,
    pub failed: Vec<String>,
    pub cancelled: Vec<String>,
    pub pending: Vec<String>,
}

impl JoinResult {
    pub fn partial(&self) -> bool {
        self.status == JoinStatus::Partial
    }

    pub fn unconfirmed(&self) -> bool {
        self.status == JoinStatus::Unconfirmed
    }
}

/// Check the identity invariants that must hold when a child is created.
pub fn validate_parent_child(
    parent_id: &str,
    parent_tenant: &str,
    parent_root: &str,
    child_parent: Option<&str>,
    child_tenant: &str,
    child_root: &str,
) -> Result<(), &'static str> {
    if child_parent != Some(parent_id) {
        return Err("RUN_PARENT_MISMATCH");
    }
    if parent_tenant != child_tenant {
        return Err("RUN_TENANT_MISMATCH");
    }
    if parent_root != child_root {
        return Err("RUN_ROOT_MISMATCH");
    }
    Ok(())
}

pub fn join_status(
    strategy: JoinStrategy,
    children: impl IntoIterator<Item = (String, RunStatus)>,
) -> JoinResult {
    let mut result = JoinResult::default();
    let mut uncertain = false;
    for (id, status) in children {
        match status {
            RunStatus::Completed => result.completed.push(id),
            RunStatus::Failed => result.failed.push(id),
            RunStatus::Interrupted => {
                uncertain = true;
                result.failed.push(id);
            }
            RunStatus::Cancelled => result.cancelled.push(id),
            _ => result.pending.push(id),
        }
    }
    let total = result.completed.len()
        + result.failed.len()
        + result.cancelled.len()
        + result.pending.len();
    result.status = match strategy {
        JoinStrategy::AnySuccess if !result.completed.is_empty() => JoinStatus::Completed,
        JoinStrategy::AnySuccess if result.pending.is_empty() => JoinStatus::Failed,
        JoinStrategy::AnySuccess => JoinStatus::Pending,
        JoinStrategy::CollectSuccess if !result.pending.is_empty() => JoinStatus::Pending,
        JoinStrategy::CollectSuccess if !result.completed.is_empty() => {
            if result.failed.is_empty() && result.cancelled.is_empty() {
                JoinStatus::Completed
            } else {
                JoinStatus::Partial
            }
        }
        JoinStrategy::CollectSuccess => JoinStatus::Failed,
        JoinStrategy::FailFast if !result.failed.is_empty() => JoinStatus::Failed,
        JoinStrategy::FailFast if !result.pending.is_empty() => JoinStatus::Pending,
        JoinStrategy::FailFast => JoinStatus::Completed,
        JoinStrategy::All if !result.pending.is_empty() => JoinStatus::Pending,
        JoinStrategy::All if result.failed.is_empty() && result.cancelled.is_empty() => {
            JoinStatus::Completed
        }
        JoinStrategy::All if result.completed.len() < total => JoinStatus::Partial,
        JoinStrategy::All => JoinStatus::Failed,
    };
    if uncertain
        && result.pending.is_empty()
        && matches!(
            strategy,
            JoinStrategy::All | JoinStrategy::CollectSuccess | JoinStrategy::FailFast
        )
    {
        result.status = JoinStatus::Unconfirmed;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_cross_tenant_or_root_children() {
        assert_eq!(
            validate_parent_child("p", "tenant-a", "root", Some("p"), "tenant-b", "root"),
            Err("RUN_TENANT_MISMATCH")
        );
        assert_eq!(
            validate_parent_child("p", "tenant-a", "root", Some("p"), "tenant-a", "other"),
            Err("RUN_ROOT_MISMATCH")
        );
    }

    #[test]
    fn join_strategies_preserve_partial_results() {
        let children = vec![
            ("a".to_owned(), RunStatus::Completed),
            ("b".to_owned(), RunStatus::Failed),
            ("c".to_owned(), RunStatus::Active),
        ];
        let result = join_status(JoinStrategy::CollectSuccess, children);
        assert_eq!(result.status, JoinStatus::Pending);
        assert!(result.completed.contains(&"a".to_owned()));
        assert!(result.failed.contains(&"b".to_owned()));
    }

    #[test]
    fn interrupted_child_marks_an_all_join_unconfirmed() {
        let result = join_status(
            JoinStrategy::All,
            vec![("a".to_owned(), RunStatus::Interrupted)],
        );
        assert_eq!(result.status, JoinStatus::Unconfirmed);
        assert!(result.unconfirmed());
    }
}

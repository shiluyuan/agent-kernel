//! Run lifecycle state and transition validation.
//!
//! This module is deliberately free of clocks, I/O and host callbacks.  The
//! Host supplies facts such as a revision and the Run Registry decides whether
//! that fact may advance the lifecycle.

use serde::{Deserialize, Serialize};

/// Product-visible lifecycle for one execution attempt.
#[derive(Clone, Copy, Debug, Deserialize, Eq, Hash, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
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
}

impl RunStatus {
    pub fn terminal(self) -> bool {
        matches!(
            self,
            Self::Completed | Self::Failed | Self::Cancelled | Self::Interrupted
        )
    }

    pub fn active(self) -> bool {
        matches!(
            self,
            Self::Admitted | Self::Starting | Self::Active | Self::Waiting | Self::Paused
        )
    }

    /// Return whether a lifecycle transition is valid.
    pub fn can_transition(self, next: Self) -> bool {
        use RunStatus::*;
        matches!(
            (self, next),
            (Created, Admitted | Failed | Cancelled)
                | (Admitted, Starting | Failed | Cancelled)
                | (Starting, Active | Failed | Cancelled)
                | (
                    Active,
                    Waiting | Paused | Completed | Failed | Cancelled | Interrupted
                )
                | (Waiting, Active | Paused | Failed | Cancelled | Interrupted)
                | (Paused, Active | Failed | Cancelled | Interrupted)
        )
    }
}

#[cfg(test)]
mod tests {
    use super::RunStatus::*;

    #[test]
    fn accepts_only_forward_run_lifecycle_transitions() {
        assert!(Created.can_transition(Admitted));
        assert!(Admitted.can_transition(Starting));
        assert!(Starting.can_transition(Active));
        assert!(Active.can_transition(Waiting));
        assert!(Waiting.can_transition(Active));
        assert!(Active.can_transition(Completed));
        assert!(!Completed.can_transition(Active));
        assert!(!Created.can_transition(Active));
    }

    #[test]
    fn identifies_terminal_and_admission_states() {
        assert!(Completed.terminal());
        assert!(Interrupted.terminal());
        assert!(!Active.terminal());
        assert!(Paused.active());
        assert!(!Created.active());
    }
}

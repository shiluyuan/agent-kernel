//! Kernel-owned lifecycle admission and identity fencing for Harness runs.
//!
//! The protocol runners remain responsible for translating vendor messages.
//! This small state machine owns the invariants that every runner must share:
//! capability admission, a single terminal outcome, post-close write
//! rejection, interrupt delivery fencing, and resume identity fencing.

use std::collections::BTreeSet;

use super::{
    AdapterOutcome, Capability, CleanupReceipt, HarnessError, InjectionRequest, InputEnvelope,
    ResumeBinding,
};

/// Immutable identity of a run while it is owned by a Harness runtime.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LifecycleIdentity {
    pub owner_id: String,
    pub run_id: String,
    pub session_id: String,
    pub runtime_revision: String,
    pub harness_id: String,
}

impl LifecycleIdentity {
    pub fn new(
        owner_id: impl Into<String>,
        run_id: impl Into<String>,
        session_id: impl Into<String>,
        runtime_revision: impl Into<String>,
        harness_id: impl Into<String>,
    ) -> Self {
        Self {
            owner_id: owner_id.into(),
            run_id: run_id.into(),
            session_id: session_id.into(),
            runtime_revision: runtime_revision.into(),
            harness_id: harness_id.into(),
        }
    }

    fn validate(&self) -> Result<(), HarnessError> {
        for (field, value) in [
            ("ownerId", &self.owner_id),
            ("runId", &self.run_id),
            ("sessionId", &self.session_id),
            ("runtimeRevision", &self.runtime_revision),
            ("harnessId", &self.harness_id),
        ] {
            if value.trim().is_empty() {
                return Err(HarnessError::InvalidRequest(field));
            }
        }
        Ok(())
    }
}

/// Public lifecycle phase. A phase is monotonic except that an interrupted
/// run may be resumed after its identity has been fenced.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum LifecyclePhase {
    New,
    Prepared,
    Running,
    Interrupted,
    Finished,
}

/// In-memory guard used by adapters and host integrations to enforce common
/// lifecycle semantics. It deliberately performs no process or I/O work.
#[derive(Clone, Debug)]
pub struct LifecycleGuard {
    identity: LifecycleIdentity,
    capabilities: BTreeSet<Capability>,
    phase: LifecyclePhase,
    terminal: Option<AdapterOutcome>,
}

impl LifecycleGuard {
    /// Create a guard for one immutable run identity and capability set.
    pub fn new<I, C>(identity: LifecycleIdentity, capabilities: I) -> Result<Self, HarnessError>
    where
        I: IntoIterator<Item = C>,
        C: Into<Capability>,
    {
        identity.validate()?;
        Ok(Self {
            identity,
            capabilities: capabilities.into_iter().map(Into::into).collect(),
            phase: LifecyclePhase::New,
            terminal: None,
        })
    }

    pub fn identity(&self) -> &LifecycleIdentity {
        &self.identity
    }

    pub fn phase(&self) -> LifecyclePhase {
        self.phase
    }

    pub fn supports(&self, capability: &str) -> bool {
        self.capabilities.contains(capability)
    }

    /// Admit required capabilities and move the run into the prepared phase.
    pub fn prepare(&mut self, required: &[Capability]) -> Result<(), HarnessError> {
        self.expect_phase(LifecyclePhase::New)?;
        for capability in required {
            if !self.supports(capability) {
                return Err(HarnessError::MissingCapability(capability.clone()));
            }
        }
        self.phase = LifecyclePhase::Prepared;
        Ok(())
    }

    pub fn start(&mut self) -> Result<(), HarnessError> {
        self.expect_phase(LifecyclePhase::Prepared)?;
        self.phase = LifecyclePhase::Running;
        Ok(())
    }

    pub fn send_input(&self, _input: &InputEnvelope) -> Result<(), HarnessError> {
        self.ensure_writable()
    }

    pub fn inject(&self, _request: &InjectionRequest) -> Result<(), HarnessError> {
        self.ensure_writable()
    }

    /// Gate delivery of body/runtime output. Callers should check this before
    /// projecting any body event to a client.
    pub fn deliver_body(&self) -> Result<(), HarnessError> {
        self.ensure_writable()
    }

    pub fn interrupt(&mut self) -> Result<(), HarnessError> {
        match self.phase {
            LifecyclePhase::Running => {
                self.phase = LifecyclePhase::Interrupted;
                Ok(())
            }
            LifecyclePhase::Interrupted => Ok(()),
            LifecyclePhase::Finished => Err(HarnessError::Lifecycle("already-finished".to_owned())),
            phase => Err(HarnessError::Lifecycle(format!(
                "interrupt-invalid-phase:{phase:?}"
            ))),
        }
    }

    /// Resume only after all execution identity fields match the original
    /// owner, run, session and runtime revision. A resumed run starts fresh
    /// output delivery in the Running phase.
    pub fn resume(&mut self, binding: &ResumeBinding) -> Result<(), HarnessError> {
        if !matches!(
            self.phase,
            LifecyclePhase::Interrupted | LifecyclePhase::New
        ) {
            return Err(HarnessError::Lifecycle(format!(
                "resume-invalid-phase:{:?}",
                self.phase
            )));
        }
        if binding.owner_id != self.identity.owner_id
            || binding.run_id != self.identity.run_id
            || binding.session_id != self.identity.session_id
            || binding.runtime_revision != self.identity.runtime_revision
        {
            return Err(HarnessError::Lifecycle(
                "resume-identity-fence-mismatch".to_owned(),
            ));
        }
        self.phase = LifecyclePhase::Running;
        Ok(())
    }

    /// Commit one terminal outcome. Repeated calls are idempotent and return
    /// the first outcome, even if a later caller supplies a different value.
    pub fn finish(&mut self, outcome: AdapterOutcome) -> Result<AdapterOutcome, HarnessError> {
        if let Some(terminal) = &self.terminal {
            return Ok(terminal.clone());
        }
        if matches!(self.phase, LifecyclePhase::New | LifecyclePhase::Prepared) {
            return Err(HarnessError::Lifecycle("finish-before-start".to_owned()));
        }
        if outcome.status.as_deref() == Some("succeeded") && !cleanup_confirmed(&outcome.cleanup) {
            return Err(HarnessError::Lifecycle(
                "succeeded-requires-confirmed-cleanup".to_owned(),
            ));
        }
        self.phase = LifecyclePhase::Finished;
        self.terminal = Some(outcome.clone());
        Ok(outcome)
    }

    fn expect_phase(&self, expected: LifecyclePhase) -> Result<(), HarnessError> {
        if self.phase == expected {
            Ok(())
        } else {
            Err(HarnessError::Lifecycle(format!(
                "expected-{expected:?}-got-{:?}",
                self.phase
            )))
        }
    }

    fn ensure_writable(&self) -> Result<(), HarnessError> {
        match self.phase {
            LifecyclePhase::Running => Ok(()),
            LifecyclePhase::Interrupted => Err(HarnessError::Lifecycle(
                "interrupted-output-fenced".to_owned(),
            )),
            LifecyclePhase::Finished => {
                Err(HarnessError::Lifecycle("closed-output-fenced".to_owned()))
            }
            phase => Err(HarnessError::Lifecycle(format!(
                "write-invalid-phase:{phase:?}"
            ))),
        }
    }
}

fn cleanup_confirmed(cleanup: &CleanupReceipt) -> bool {
    cleanup.process_reaped && cleanup.channels_closed && cleanup.leases_released
}

#[cfg(test)]
mod tests {
    use super::*;

    fn guard() -> LifecycleGuard {
        LifecycleGuard::new(
            LifecycleIdentity::new("owner-a", "run-a", "session-a", "rev-a", "fixture"),
            ["stream".to_owned(), "resume".to_owned()],
        )
        .unwrap()
    }

    fn confirmed(status: &str) -> AdapterOutcome {
        AdapterOutcome {
            cleanup: CleanupReceipt {
                process_reaped: true,
                channels_closed: true,
                leases_released: true,
                ..CleanupReceipt::default()
            },
            status: Some(status.to_owned()),
        }
    }

    #[test]
    fn lifecycle_admits_capabilities_and_fences_writes_after_close() {
        let mut guard = guard();
        assert!(guard.prepare(&["stream".into()]).is_ok());
        assert!(guard.prepare(&["stream".into()]).is_err());
        assert!(guard.start().is_ok());
        assert!(guard.send_input(&InputEnvelope::default()).is_ok());
        assert!(guard.inject(&InjectionRequest::default()).is_ok());

        let first = guard.finish(confirmed("succeeded")).unwrap();
        let second = guard
            .finish(AdapterOutcome {
                cleanup: CleanupReceipt::default(),
                status: Some("failed".into()),
            })
            .unwrap();
        assert_eq!(first, second);
        assert_eq!(guard.phase(), LifecyclePhase::Finished);
        assert!(guard.send_input(&InputEnvelope::default()).is_err());
        assert!(guard.deliver_body().is_err());
    }

    #[test]
    fn lifecycle_rejects_unsupported_capabilities_and_unconfirmed_success() {
        let mut guard = guard();
        assert!(matches!(
            guard.prepare(&["mcp".into()]),
            Err(HarnessError::MissingCapability(capability)) if capability == "mcp"
        ));
        assert!(matches!(
            guard.finish(confirmed("succeeded")),
            Err(HarnessError::Lifecycle(reason)) if reason == "finish-before-start"
        ));

        guard.prepare(&["stream".into()]).unwrap();
        guard.start().unwrap();
        assert!(matches!(
            guard.finish(AdapterOutcome {
                cleanup: CleanupReceipt::default(),
                status: Some("succeeded".into()),
            }),
            Err(HarnessError::Lifecycle(reason)) if reason == "succeeded-requires-confirmed-cleanup"
        ));
    }

    #[test]
    fn interrupt_is_idempotent_and_fences_delivery_until_a_matching_resume() {
        let mut guard = guard();
        guard.prepare(&["stream".into()]).unwrap();
        guard.start().unwrap();
        guard.interrupt().unwrap();
        guard.interrupt().unwrap();
        assert_eq!(guard.phase(), LifecyclePhase::Interrupted);
        assert!(guard.deliver_body().is_err());

        let wrong = ResumeBinding {
            owner_id: "owner-b".into(),
            run_id: "run-a".into(),
            session_id: "session-a".into(),
            runtime_revision: "rev-a".into(),
            checkpoint: None,
        };
        assert!(matches!(
            guard.resume(&wrong),
            Err(HarnessError::Lifecycle(reason)) if reason == "resume-identity-fence-mismatch"
        ));
        let matching = ResumeBinding {
            owner_id: "owner-a".into(),
            run_id: "run-a".into(),
            session_id: "session-a".into(),
            runtime_revision: "rev-a".into(),
            checkpoint: None,
        };
        guard.resume(&matching).unwrap();
        assert_eq!(guard.phase(), LifecyclePhase::Running);
        assert!(guard.deliver_body().is_ok());
    }

    #[test]
    fn identity_requires_owner_run_session_revision_and_harness() {
        assert!(
            LifecycleGuard::new(
                LifecycleIdentity::new("", "run", "session", "revision", "fixture"),
                std::iter::empty::<String>(),
            )
            .is_err()
        );
        assert!(
            LifecycleGuard::new(
                LifecycleIdentity::new("owner", "run", "session", "revision", ""),
                std::iter::empty::<String>(),
            )
            .is_err()
        );
    }
}

//! Native session decisions under the host's exclusive row lock. Only facts
//! cross the Wasm boundary. The host owns IDs, route digests and durable I/O.

/// A same-value write still supersedes a continuation. Old v1 reservations
/// have no generation and can only be checked against their captured value.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn session_continuation(
    caller_current: bool,
    has_reserved_version: bool,
    reserved_version_current: bool,
    same_state: bool,
) -> bool {
    caller_current && same_state && (!has_reserved_version || reserved_version_current)
}

/// A read may race the expiry sweep. An in-flight effect stays uncertain
/// unless the terminal run proves the outcome of a cancellation.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Receipt {
    Unchanged,
    Expired,
    Unconfirmed,
    Accepted,
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn session_receipt(
    in_flight: bool,
    cancel: bool,
    live: bool,
    cancelled: bool,
    interrupted: bool,
    expired: bool,
) -> Receipt {
    use Receipt::*;
    match (in_flight, cancel, live) {
        (true, true, false) if cancelled => Accepted,
        (true, true, false) if !interrupted => Expired,
        (true, _, _) => Unconfirmed,
        (false, _, _) if !live || expired => Expired,
        _ => Unchanged,
    }
}

/// A matching identity must also describe the exact committed generation.
/// An outstanding lease marker fences a previous crash or uncertain effect.
#[derive(Clone, Copy)]
pub struct Guard {
    pub same_identity: bool,
    pub same_generation: bool,
    pub outstanding_lease: bool,
}

impl Guard {
    pub const fn reusable(self) -> bool {
        self.same_identity && self.same_generation && !self.outstanding_lease
    }
}

#[derive(Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Reservation {
    Conflict = 0,
    Fresh = 1,
    Resume = 2,
}

/// Reset discards all native state. It does not authorize another active
/// writer. Acquire the logical session lease before making this decision.
pub const fn reserve(reset: bool, legacy_id: bool, prior: Option<Guard>) -> Reservation {
    if reset {
        return Reservation::Fresh;
    }
    match prior {
        _ if legacy_id => Reservation::Conflict,
        None => Reservation::Fresh,
        Some(guard) if guard.reusable() => Reservation::Resume,
        _ => Reservation::Conflict,
    }
}

#[derive(Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Settlement {
    /// Do not move the cursor, release the guard, or adopt a returned ID.
    Hold = 0,
    Clear = 1,
    KeepPrior = 2,
    BindCandidate = 3,
}

#[derive(Clone, Copy)]
pub struct Completion {
    pub owns_lease: bool,
    /// Also true if the host proved that no input was ever dispatched.
    pub confirmed: bool,
    pub unknown_effect: bool,
    pub succeeded: bool,
    pub has_prior: bool,
    pub has_candidate: bool,
    pub same_native_id: bool,
}

impl Completion {
    pub const fn settle(self) -> Settlement {
        if !self.owns_lease || !self.confirmed || self.unknown_effect {
            return Settlement::Hold;
        }
        if self.has_prior {
            if self.succeeded && (!self.has_candidate || !self.same_native_id) {
                return Settlement::Hold;
            }
            return Settlement::KeepPrior;
        }
        if self.succeeded && self.has_candidate {
            Settlement::BindCandidate
        } else {
            Settlement::Clear
        }
    }
}

// Wasm i32 arguments carry only comparisons made by the trusted host.
// A host-managed binding and a portable history must never both select a route.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn session_source(
    resume: u32,
    reset: u32,
    supplied_native: u32,
    history: u32,
    plan: u32,
    actor_matches: u32,
) -> u32 {
    if supplied_native != 0
        || actor_matches != 1
        || (history != 0 && plan != 0)
        || (resume != 0 && (history != 0 || plan != 0))
    {
        return 0; // conflicting sources
    }
    if reset != 0 && resume == 0 {
        return 1; // invalid reset
    }
    2 // permitted
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn session_reserve(
    reset: u32,
    legacy_id: u32,
    has_prior: u32,
    outstanding_lease: u32,
    same_generation: u32,
    same_identity: u32,
) -> u32 {
    let prior = (has_prior != 0).then_some(Guard {
        same_identity: same_identity == 1,
        same_generation: same_generation == 1,
        outstanding_lease: outstanding_lease != 0,
    });
    reserve(reset == 1, legacy_id != 0, prior) as u32
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn session_settle(
    owns_lease: u32,
    confirmed: u32,
    unknown_effect: u32,
    succeeded: u32,
    has_prior: u32,
    has_candidate: u32,
    same_native_id: u32,
) -> u32 {
    Completion {
        owns_lease: owns_lease == 1,
        confirmed: confirmed == 1,
        unknown_effect: unknown_effect != 0,
        succeeded: succeeded == 1,
        has_prior: has_prior != 0,
        has_candidate: has_candidate == 1,
        same_native_id: same_native_id == 1,
    }
    .settle() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn continuations_require_the_captured_generation_when_available() {
        assert!(session_continuation(true, true, true, true));
        assert!(!session_continuation(true, true, false, true));
        assert!(session_continuation(true, false, false, true));
        for versioned in [false, true] {
            assert!(!session_continuation(false, versioned, true, true));
            assert!(!session_continuation(true, versioned, true, false));
        }
    }

    #[test]
    fn expiry_does_not_turn_an_uncertain_effect_into_a_known_failure() {
        use Receipt::*;
        let read = session_receipt;
        assert_eq!(read(false, false, true, false, false, false), Unchanged);
        assert_eq!(read(false, false, true, false, false, true), Expired);
        assert_eq!(read(false, false, false, false, false, false), Expired);
        for expired in [false, true] {
            assert_eq!(read(true, false, true, false, false, expired), Unconfirmed);
            assert_eq!(read(true, false, false, true, false, expired), Unconfirmed);
            assert_eq!(read(true, true, false, true, false, expired), Accepted);
            assert_eq!(read(true, true, false, false, true, expired), Unconfirmed);
            assert_eq!(read(true, true, false, false, false, expired), Expired);
        }
    }

    #[test]
    fn only_the_exact_unleased_generation_can_resume() {
        use Reservation::*;
        assert_eq!(reserve(false, false, None), Fresh);
        assert_eq!(reserve(false, true, None), Conflict);
        let guard = Guard {
            same_identity: true,
            same_generation: true,
            outstanding_lease: false,
        };
        assert_eq!(reserve(false, false, Some(guard)), Resume);
        for stale in [
            Guard {
                same_identity: false,
                ..guard
            },
            Guard {
                same_generation: false,
                ..guard
            },
            Guard {
                outstanding_lease: true,
                ..guard
            },
        ] {
            assert_eq!(reserve(false, false, Some(stale)), Conflict);
            assert_eq!(reserve(true, false, Some(stale)), Fresh);
        }
    }

    #[test]
    fn uncertainty_always_fences_even_a_matching_success() {
        use Settlement::*;
        let success = Completion {
            owns_lease: true,
            confirmed: true,
            unknown_effect: false,
            succeeded: true,
            has_prior: true,
            has_candidate: true,
            same_native_id: true,
        };
        assert_eq!(success.settle(), KeepPrior);
        for uncertain in [
            Completion {
                owns_lease: false,
                ..success
            },
            Completion {
                confirmed: false,
                ..success
            },
            Completion {
                unknown_effect: true,
                ..success
            },
            Completion {
                same_native_id: false,
                ..success
            },
            Completion {
                has_candidate: false,
                ..success
            },
        ] {
            assert_eq!(uncertain.settle(), Hold);
        }
        let first = Completion {
            has_prior: false,
            same_native_id: false,
            ..success
        };
        assert_eq!(first.settle(), BindCandidate);
        assert_eq!(
            Completion {
                succeeded: false,
                ..first
            }
            .settle(),
            Clear
        );
    }
}

//! Queue and injection decisions. The host supplies facts from the same
//! database transaction that applies each decision; timestamps never cross
//! the Wasm boundary and the policy cannot dispatch work.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Turn {
    Keep = 0,
    Accept = 1,
    Expire = 2,
    Cancel = 3,
    Reselect = 4,
}

/// Only admit the current head. A head selected before awaiting application
/// callbacks is a hint, never a reservation.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn queue_admit(queued: bool, expired: bool, first: bool) -> Turn {
    match (queued, expired, first) {
        (false, _, _) => Turn::Keep,
        (true, true, _) => Turn::Expire,
        (true, false, false) => Turn::Reselect,
        _ => Turn::Accept,
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn queue_cancel(queued: bool, expired: bool) -> Turn {
    match (queued, expired) {
        (false, _) => Turn::Keep,
        (true, true) => Turn::Expire,
        (true, false) => Turn::Cancel,
    }
}

/// Destination in the list after removing the item. Missing item or anchor
/// returns -1, stale revision returns -2. An omitted anchor is the tail.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn queue_move(current: bool, len: i32, from: i32, anchor: i32, after: bool) -> i32 {
    if !current {
        return -2;
    }
    if !(0..len).contains(&from) || !(0..=len).contains(&anchor) {
        return -1;
    }
    if anchor == from {
        return from;
    }
    if anchor == len {
        return len - 1;
    }
    anchor - i32::from(from < anchor) + i32::from(after)
}

/// Ordered like the host's storage phase table. A deferred transport and a
/// deferred adapter are different: only the latter still has readable text.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
#[repr(u32)]
pub enum Injection {
    Submitted,
    Deferred,
    Dispatching,
    Accepted,
    Applied,
    Rejected,
    Unconfirmed,
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u32)]
pub enum Action {
    Inspect,
    Claim,
    Defer,
    Apply,
    Pending,
    Delivered,
    Rejected,
    Unconfirmed,
    Close,
    Expired,
}

impl Injection {
    pub fn transition(self, event: Action, live: bool, uncertain: bool) -> Self {
        use Injection::*;
        // A final provider fact, committed under its source lease, can resolve a
        // provisional or uncertain handoff. No RPC may undo a committed fact.
        if matches!(self, Dispatching | Accepted | Unconfirmed) || (self == Deferred && uncertain) {
            match event {
                Action::Expired if self == Dispatching => return Expired,
                Action::Delivered => return Applied,
                Action::Rejected => return Rejected,
                Action::Unconfirmed => return Unconfirmed,
                _ => {}
            }
        }
        if !live || event == Action::Close {
            return match self {
                Dispatching | Accepted => Unconfirmed,
                Deferred if uncertain => Unconfirmed,
                Submitted | Deferred => Expired,
                _ => self,
            };
        }
        match (self, event) {
            (Submitted, Action::Claim) => Dispatching,
            (Dispatching, Action::Inspect) => Unconfirmed,
            (Submitted | Deferred, Action::Apply) => Applied,
            (Dispatching, Action::Pending) => Accepted,
            (Dispatching, Action::Defer) => Deferred,
            _ => self,
        }
    }
}

/// Use scalar wire codes instead of accepting arbitrary discriminants from Wasm.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn queue_injection(phase: u32, action: u32, live: bool, uncertain: bool) -> u32 {
    use Injection::*;
    const PHASES: [Injection; 8] = [
        Submitted,
        Deferred,
        Dispatching,
        Accepted,
        Applied,
        Rejected,
        Unconfirmed,
        Expired,
    ];
    const EVENTS: [Action; 10] = [
        Action::Inspect,
        Action::Claim,
        Action::Defer,
        Action::Apply,
        Action::Pending,
        Action::Delivered,
        Action::Rejected,
        Action::Unconfirmed,
        Action::Close,
        Action::Expired,
    ];
    match (PHASES.get(phase as usize), EVENTS.get(action as usize)) {
        (Some(state), Some(event)) => state.transition(*event, live, uncertain) as u32,
        _ => u32::MAX,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_current_live_head_is_admitted() {
        assert_eq!(queue_admit(true, false, true), Turn::Accept);
        assert_eq!(queue_admit(true, false, false), Turn::Reselect);
        assert_eq!(queue_admit(true, true, false), Turn::Expire);
        assert_eq!(queue_admit(false, false, true), Turn::Keep);
        assert_eq!(queue_cancel(true, false), Turn::Cancel);
        assert_eq!(queue_cancel(true, true), Turn::Expire);
        assert_eq!(queue_cancel(false, false), Turn::Keep);
    }

    #[test]
    fn moves_are_relative_to_the_surviving_anchor() {
        for len in 1..=15 {
            for from in 0..len {
                for anchor in 0..=len {
                    for after in [true, false] {
                        let dest = queue_move(true, len, from, anchor, after);
                        assert!((0..len).contains(&dest));
                        if from == anchor {
                            assert_eq!(dest, from);
                        } else if anchor == len {
                            assert_eq!(dest, len - 1);
                        } else {
                            let mut rows: Vec<_> = (0..len).collect();
                            let item = rows.remove(from as usize);
                            rows.insert(dest as usize, item);
                            let adjacent = if after { dest - 1 } else { dest + 1 };
                            assert_eq!(rows[adjacent as usize], anchor);
                        }
                    }
                }
            }
        }
        assert_eq!(queue_move(false, 3, 0, 0, true), -2);
        assert_eq!(queue_move(true, 3, 0, -1, true), -1);
        assert_eq!(queue_move(true, 0, 0, 0, true), -1);
    }

    #[test]
    fn deferred_transport_cannot_claim_success_on_close() {
        use Injection::*;
        for stage in [Dispatching, Accepted] {
            assert_eq!(stage.transition(Action::Close, true, false), Unconfirmed);
        }
        assert_eq!(Deferred.transition(Action::Apply, false, false), Expired);
        assert_eq!(Deferred.transition(Action::Close, true, true), Unconfirmed);
        assert_eq!(
            Unconfirmed.transition(Action::Delivered, false, true),
            Applied
        );
        for stage in [Applied, Rejected, Expired] {
            for event in [
                Action::Pending,
                Action::Defer,
                Action::Delivered,
                Action::Close,
            ] {
                assert_eq!(stage.transition(event, true, false), stage);
            }
        }
        assert_eq!(queue_injection(99, 0, true, false), u32::MAX);
    }
}

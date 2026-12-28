//! Shared decisions for transient SDK calls and durable host receipts.
//! A missing payload never removes an operation's identity or authorizes retry.

pub const MAX_CALLS: usize = 8192;
const REPLY_BUDGET: u32 = 8 * 1024 * 1024;

#[repr(u32)]
#[derive(Debug, PartialEq, Eq)]
pub enum Admission {
    Dispatch = 1,
    Join,
    Replay,
    Unavailable,
    Conflict,
    Full,
}

/// Durable hosts supply a locked receipt, never a joinable promise. Only the
/// SDK has a bounded in-process map, so it alone supplies the capacity flag.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn tool_admit(
    exists: bool,
    matches: bool,
    joinable: bool,
    cached: bool,
    tracked: usize,
) -> Admission {
    if !exists {
        if tracked >= MAX_CALLS {
            Admission::Full
        } else {
            Admission::Dispatch
        }
    } else if !matches {
        Admission::Conflict
    } else if joinable {
        Admission::Join
    } else if cached {
        Admission::Replay
    } else {
        Admission::Unavailable
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn tool_keep_reply(retained: u32, bytes: u32) -> bool {
    retained <= REPLY_BUDGET && bytes <= REPLY_BUDGET - retained
}

/// 1 commits, 0 acknowledges a duplicate, -1 rejects a contradictory receipt.
/// Only an explicit lookup can settle an uncertain outcome. Pending operations
/// are owned by their original executor until recovery fences its lease.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn tool_settle(
    pending: bool,
    unknown: bool,
    reconcile: bool,
    duplicate: bool,
) -> i32 {
    if duplicate {
        0
    } else if pending != unknown && reconcile == unknown {
        1
    } else {
        -1
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn receipt_lease(timeout: u32, attempts: u32, backoff: u32) -> u32 {
    if !(1..=60000).contains(&timeout)
        || !(1..=5).contains(&attempts)
        || !(1..=5000).contains(&backoff)
    {
        return 0;
    }
    attempts * timeout + ((1 << (attempts - 1)) - 1) * backoff + 500
}

/// A zero delay ends the read-only lookup. A Retry-After beyond this lease
/// stays in durable storage and is never truncated to an earlier deadline.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn receipt_retry(
    timeout: u32,
    attempts: u32,
    backoff: u32,
    attempt: u32,
    status: i32,
    cooldown: f64,
    remaining: f64,
) -> u32 {
    if receipt_lease(timeout, attempts, backoff) == 0
        || attempt == 0
        || attempt >= attempts
        || !matches!(status, 0 | 408 | 429 | 500 | 502 | 503 | 504)
        || !cooldown.is_finite()
        || !remaining.is_finite()
    {
        return 0;
    }
    let delay = (backoff << (attempt - 1)).max(cooldown as u32);
    if f64::from(delay) + f64::from(timeout) < remaining && cooldown <= f64::from(delay) {
        delay
    } else {
        0
    }
}

#[cfg(test)]
mod tests {
    use super::{Admission::*, *};

    #[test]
    fn retained_identity_survives_capacity_and_cache_pressure() {
        assert_eq!(tool_admit(false, false, false, false, 0), Dispatch);
        assert_eq!(tool_admit(false, false, false, false, MAX_CALLS), Full);
        assert_eq!(tool_admit(true, false, true, true, MAX_CALLS), Conflict);
        assert_eq!(tool_admit(true, true, true, false, MAX_CALLS), Join);
        assert_eq!(tool_admit(true, true, false, true, MAX_CALLS), Replay);
        assert_eq!(tool_admit(true, true, false, false, MAX_CALLS), Unavailable);
        assert!(tool_keep_reply(REPLY_BUDGET - 1, 1));
        assert!(!tool_keep_reply(u32::MAX, 1));
        assert!(!tool_keep_reply(1, u32::MAX));
    }

    #[test]
    fn only_the_owner_of_a_transition_can_settle_it() {
        for reconcile in [false, true] {
            assert_eq!(tool_settle(false, false, reconcile, false), -1);
            assert_eq!(tool_settle(false, false, reconcile, true), 0);
            assert_eq!(tool_settle(!reconcile, reconcile, reconcile, false), 1);
            assert_eq!(tool_settle(reconcile, !reconcile, reconcile, false), -1);
        }
    }

    #[test]
    fn retry_must_fit_an_entire_attempt_inside_the_lease() {
        assert_eq!(receipt_lease(60000, 5, 5000), 375500);
        assert_eq!(receipt_lease(1, 0, 1), 0);
        let retry =
            |attempt, status, cooldown| receipt_retry(100, 3, 10, attempt, status, cooldown, 150.);
        assert_eq!(retry(2, 0, 0.), 20);
        assert_eq!(retry(2, 429, 49.), 49);
        assert_eq!(retry(2, 429, 50.), 0);
        assert_eq!(retry(2, 503, f64::INFINITY), 0);
        assert_eq!(retry(3, 500, 0.), 0);
        assert_eq!(retry(1, 401, 0.), 0);
        assert_eq!(retry(1, -1, 0.), 0);
    }
}

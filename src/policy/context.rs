//! Allocation-free history policy shared by the worker and Node hosts.
//! Callers serialize each group and count tokens locally. Only sizes, counts
//! and decisions cross the Wasm boundary, never text or host callbacks.

pub const HISTORY_BYTES: usize = 256 * 1024;
pub const HISTORY_MESSAGES: usize = 128;
pub const CONTENT_CHARS: usize = 65536;
pub const ID_CHARS: usize = 512;

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_max_bytes() -> usize {
    HISTORY_BYTES
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_max_messages() -> usize {
    HISTORY_MESSAGES
}

pub fn valid_history_limit(max_bytes: usize, max_messages: usize) -> bool {
    (2..=HISTORY_BYTES).contains(&max_bytes) && max_messages <= HISTORY_MESSAGES
}

/// No execution can admit more than this many complete user/assistant pairs.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_tail(max_messages: usize) -> usize {
    max_messages.min(HISTORY_MESSAGES) / 2
}

/// Never reuse a summary which includes turns now in the visible suffix.
/// Return the next batch length, zero at completion, or -1 to restart.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_summary_batch(through: u32, omitted: u32) -> i32 {
    match omitted.checked_sub(through) {
        Some(remaining) => remaining.min(64) as i32,
        None => -1,
    }
}

/// Join two JSON arrays without splitting the next group. A worker without
/// history reports zero bytes, while the SDK serializes an empty array as [].
/// Return the new encoded length, or zero if the entire group cannot fit.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_append(
    max_bytes: usize,
    max_messages: usize,
    bytes: usize,
    messages: usize,
    group_bytes: usize,
    group_messages: usize,
) -> usize {
    if !valid_history_limit(max_bytes, max_messages)
        || messages.saturating_add(group_messages) > max_messages
        || bytes > max_bytes
        || group_bytes > max_bytes
        || group_bytes < 2
    {
        return 0;
    }
    let total = if messages == 0 {
        group_bytes
    } else if group_messages == 0 {
        bytes
    } else {
        // Joining adjacent nonempty arrays replaces "][" with a comma.
        bytes + group_bytes - 1
    };
    if total <= max_bytes { total } else { 0 }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_summary_bytes(max_bytes: usize) -> usize {
    (max_bytes / 4).min(4096)
}

/// The caller includes one placeholder message containing the fixed title.
/// Both the placeholder and the summary string already count their quotes.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_reserve_summary(max_bytes: usize, summary_bytes: usize) -> usize {
    if !(3..=max_bytes).contains(&summary_bytes) {
        return 0;
    }
    max_bytes - (summary_bytes - 2)
}

/// Visit the opening request, then up to eight recent ones, without repeats.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_excerpt_index(turns: usize, rank: usize) -> i32 {
    if rank >= turns || rank > 8 {
        -1
    } else if rank == 0 {
        0
    } else {
        (turns - rank) as i32
    }
}

/// Excerpt text costs exclude the outer JSON quotes and escaped line breaks.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_excerpt_bytes(max_bytes: usize, used: usize, lines: usize) -> usize {
    let budget = max_bytes.saturating_sub(2);
    let remaining = budget
        .saturating_sub(used)
        .saturating_sub(lines.saturating_mul(2));
    remaining.min((budget / 3).max(4))
}

/// The host may provide safe JS integers larger than u32. The native worker
/// may also receive a saturating usize::MAX from a custom counter.
#[derive(Clone, Copy)]
pub struct TokenWindow(u64);

impl TokenWindow {
    pub fn new(limit: u64, reserve: u64) -> Option<Self> {
        (reserve < limit).then(|| Self(limit - reserve))
    }

    pub fn remaining(self, used: u64) -> Option<u64> {
        self.0.checked_sub(used)
    }
}

// All token values arrive as nonnegative safe JS integers. f64 preserves
// their full range without a BigInt interface or Wasm i32 truncation.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_token_allowance(limit: f64, reserve: f64) -> f64 {
    TokenWindow::new(limit as u64, reserve as u64).map_or(0.0, |window| window.0 as f64)
}

/// Return the number of messages to remove before recounting, 0 for a fit
/// and -1 if only mandatory input remains. Preserve the last turn in
/// preference to an older summary. Never evict an explicit memory.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn context_token_action(
    allowance: f64,
    used: f64,
    kept_turns: usize,
    has_summary: u32,
) -> i32 {
    if TokenWindow(allowance as u64)
        .remaining(used as u64)
        .is_some()
    {
        0
    } else if has_summary != 0 && kept_turns <= 1 {
        1
    } else if kept_turns > 0 {
        2
    } else {
        -1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_plans_keep_pairs_and_reject_overlapping_checkpoints() {
        assert_eq!(context_tail(1), 0);
        assert_eq!(context_tail(5), 2);
        assert_eq!(context_tail(usize::MAX), 64);
        assert_eq!(context_summary_batch(0, u32::MAX), 64);
        assert_eq!(context_summary_batch(55, 53), -1);
        assert_eq!(context_summary_batch(55, 55), 0);
        assert_eq!(context_summary_batch(55, 60), 5);
    }

    #[test]
    fn joins_complete_groups_on_exact_byte_and_message_boundaries() {
        for empty in [0, 2] {
            assert_eq!(context_append(18, 2, empty, 0, 18, 2), 18);
        }
        // A summary + a complete exchange that includes a tool call/result.
        assert_eq!(context_append(36, 5, 10, 1, 27, 4), 36);
        assert_eq!(context_append(35, 5, 10, 1, 27, 4), 0);
        assert_eq!(context_append(36, 4, 10, 1, 27, 4), 0);
        assert_eq!(context_append(36, 4, 10, 1, usize::MAX, 1), 0);
        assert_eq!(context_append(36, 4, 10, 1, 27, usize::MAX), 0);
        assert_eq!(context_append(2, 0, 0, 0, 2, 0), 2);
        assert_eq!(context_append(2, 0, 0, 0, 3, 1), 0);
    }

    #[test]
    fn reserves_summary_space_and_charges_escaped_separators() {
        assert_eq!(context_summary_bytes(1027), 256);
        assert_eq!(context_summary_bytes(HISTORY_BYTES), 4096);
        assert_eq!(context_reserve_summary(100, 5), 97);
        assert_eq!(context_reserve_summary(100, 101), 0);
        assert_eq!(context_excerpt_index(1, 0), 0);
        assert_eq!(context_excerpt_index(1, 1), -1);
        assert_eq!(context_excerpt_index(12, 1), 11);
        assert_eq!(context_excerpt_index(12, 9), -1);
        assert_eq!(context_excerpt_bytes(32, 0, 0), 10);
        assert_eq!(context_excerpt_bytes(32, 20, 2), 6);
        assert_eq!(context_excerpt_bytes(32, 26, 3), 0);
    }

    #[test]
    fn recounts_after_each_removal_and_keeps_required_input() {
        let large = 9_007_199_254_740_991.0;
        assert_eq!(context_token_allowance(large, large - 1.0), 1.0);
        assert_eq!(context_token_allowance(42.0, 42.0), 0.0);
        assert_eq!(context_token_action(large, large, 0, 0), 0);
        assert_eq!(context_token_action(large - 1.0, large, 2, 1), 2);
        assert_eq!(context_token_action(40.0, 41.0, 1, 1), 1);
        assert_eq!(context_token_action(40.0, 41.0, 1, 0), 2);
        assert_eq!(context_token_action(40.0, 41.0, 0, 0), -1);
        let window = TokenWindow::new(u32::MAX.into(), 1).unwrap();
        assert_eq!(window.remaining(u64::MAX), None);
    }
}

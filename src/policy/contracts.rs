//! Portable decisions over facts. The caller owns JSON decoding, credentials,
//! identities, durable state and the append/ACK boundary.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize),
    serde(rename_all = "lowercase")
)]
#[repr(u32)]
pub enum Phase {
    #[default]
    Idle,
    Running,
    Ended,
    Closed,
}

use Phase::*;
pub const PHASES: [Phase; 4] = [Idle, Running, Ended, Closed];
pub const EARLY: &[&str] = &["failed", "cancelled", "interrupted"];
pub const TRANSITIONS: &[(Phase, &str, Phase)] = &[
    (Idle, "run.input_accepted", Running),
    (Running, "run.native_ended", Ended),
    (Idle, "run.closed", Closed),
    (Running, "run.closed", Closed),
    (Ended, "run.closed", Closed),
];

pub const PHASE_ERRORS: [&str; 4] = [
    "runtime_event_after_close",
    "runtime_close_before_input",
    "runtime_native_end_before_input",
    "runtime_invalid_transition",
];

impl Phase {
    fn advance_kind(self, kind: &str, early: bool) -> Result<Self, usize> {
        match (self, kind) {
            (Closed, _) => return Err(0),
            (Idle, "run.closed") if !early => return Err(1),
            (Idle, "run.native_ended") => return Err(2),
            _ => {}
        }
        let mut known = false;
        for &(from, event, to) in TRANSITIONS {
            if event == kind {
                if from == self {
                    return Ok(to);
                }
                known = true;
            }
        }
        if known { Err(3) } else { Ok(self) }
    }
    pub fn transition(self, kind: &str, early: bool) -> Result<Self, &'static str> {
        self.advance_kind(kind, early).map_err(|i| PHASE_ERRORS[i])
    }
}

// JS passes indices in the generated manifest, never the event body.
// A zero rule means an event that does not change the execution phase.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn event_phase(phase: usize, rule: usize, early: bool) -> i32 {
    let Some(current) = PHASES.get(phase) else {
        return -4;
    };
    let kind = if rule == 0 {
        ""
    } else if let Some(rule) = TRANSITIONS.get(rule - 1) {
        rule.1
    } else {
        return -4;
    };
    match current.advance_kind(kind, early) {
        Ok(next) => next as i32,
        Err(index) => -(index as i32 + 1),
    }
}

/// 0 rejects a gap, 1 requires checking the committed digest, 2 appends.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn event_sequence(seq: u64, through: u64, recovering: bool) -> u32 {
    if seq == 0 {
        return 0;
    }
    if !recovering && seq <= through {
        return 1;
    }
    if through.checked_add(1) == Some(seq) {
        2
    } else {
        0
    }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn approval_valid(request: bool, pending: bool) -> bool {
    request != pending
}

pub const QUESTION_KINDS: [&str; 3] = ["text", "single", "multiple"];

/// The host can project fewer options than the worker offered. Each boundary
/// supplies membership facts against its own authoritative offer. A value is
/// absent (0), a string (1), an array (2), or malformed (3).
/// 0 invalid, 1 unoffered, 2 accepted.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn answer_check(
    kind: usize,
    required: bool,
    value: u32,
    nonempty: bool,
    distinct: bool,
    offered: bool,
) -> u32 {
    let Some(kind) = QUESTION_KINDS.get(kind) else {
        return 0;
    };
    match (*kind, value) {
        (_, 0) if !required => 2,
        ("text", 1) if !required || nonempty => 2,
        ("multiple", 2) if !distinct || (required && !nonempty) => 0,
        ("single", 1) | ("multiple", 2) => {
            if offered {
                2
            } else {
                1
            }
        }
        _ => 0,
    }
}

pub const MAX_ID: usize = 256;
pub const MAX_SUMMARY: usize = 4096;
pub const MAX_DETAILS_BYTES: usize = 64 * 1024;
pub const MAX_GATE_REQUIREMENTS: usize = 64;
pub const MAX_SAFE_MS: u64 = (1 << 53) - 1;

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn evidence_text(bytes: usize, summary: bool, blank: bool, control: bool) -> bool {
    !blank && !control && bytes <= if summary { MAX_SUMMARY } else { MAX_ID }
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn evidence_record(recorded_ms: u64, details_bytes: usize) -> bool {
    recorded_ms <= MAX_SAFE_MS && details_bytes <= MAX_DETAILS_BYTES
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn evidence_requirements(count: usize, unique: usize) -> bool {
    count > 0 && count <= MAX_GATE_REQUIREMENTS && count == unique
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize, serde::Deserialize),
    serde(rename_all = "snake_case")
)]
#[repr(u8)]
pub enum EvidenceStatus {
    Pending = 1,
    Passed,
    Failed,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize),
    serde(rename_all = "lowercase")
)]
#[repr(u8)]
pub enum Bucket {
    Missing,
    Passed,
    Pending,
    Failed,
}

impl EvidenceStatus {
    pub fn bucket(self) -> Bucket {
        match self {
            Self::Pending | Self::Unknown => Bucket::Pending,
            Self::Passed => Bucket::Passed,
            Self::Failed => Bucket::Failed,
        }
    }
}

/// Input is one status code per requirement in declaration order, zero for
/// missing. Replace each with its bucket. Unknown codes fail closed.
pub fn evaluate_gate(rows: &mut [u8]) -> bool {
    let mut passed = evidence_requirements(rows.len(), rows.len());
    for row in rows {
        use EvidenceStatus::*;
        let bucket = [Pending, Passed, Failed, Unknown]
            .into_iter()
            .find(|status| *status as u8 == *row)
            .map_or(Bucket::Missing, EvidenceStatus::bucket);
        *row = bucket as u8;
        passed &= bucket == Bucket::Passed;
    }
    passed
}

#[cfg(target_arch = "wasm32")]
thread_local! {
    static ROWS: std::cell::RefCell<[u8; MAX_GATE_REQUIREMENTS]> =
        const { std::cell::RefCell::new([0; MAX_GATE_REQUIREMENTS]) };
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn evidence_rows() -> *mut u8 {
    ROWS.with(|r| r.as_ptr().cast())
}
#[cfg(target_arch = "wasm32")]
#[unsafe(no_mangle)]
pub extern "C" fn evidence_evaluate(count: usize) -> bool {
    ROWS.with_borrow_mut(|r| r.get_mut(..count).is_some_and(evaluate_gate))
}

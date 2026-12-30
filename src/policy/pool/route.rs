//! The Node host projects the selected config, the worker checks the resolved
//! launch again. Only driver capabilities and flags, never env values, cross
//! the Wasm boundary.

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Mode {
    Ephemeral = 0,
    Session = 1,
    Shared = 2,
}

impl Mode {
    pub const fn name(self) -> &'static str {
        match self {
            Self::Ephemeral => "ephemeral",
            Self::Session => "session",
            Self::Shared => "shared",
        }
    }
}

/// A host may narrow a driver strategy. One-use MCP endpoints and DSH
/// steering grants always bind a process to a single execution.
pub fn resolve(
    supported: Mode,
    requested: Mode,
    dynamic: bool,
    dsh: bool,
    steering: bool,
) -> Option<Mode> {
    if requested > supported {
        return None;
    }
    Some(if dynamic || (dsh && steering) {
        Mode::Ephemeral
    } else {
        requested
    })
}

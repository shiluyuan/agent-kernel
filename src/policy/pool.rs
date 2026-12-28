//! Deterministic worker selection for the Rust server and multi-owner host.
//! An affinity survives cancellation until the *physical* process has exited.

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Decision {
    Launch,
    Use(usize),
    Retire(usize),
    Wait,
}

pub(crate) struct Candidate<T> {
    pub affinity: bool,
    pub same_route: bool,
    pub active: usize,
    pub retiring: bool,
    pub last: T,
}

/// Prefer the session's current worker, even if another worker has capacity.
/// Never evict more idle workers while waiting for one to exit.
pub(crate) fn choose<T: Ord>(
    slots: impl ExactSizeIterator<Item = Candidate<T>>,
    limit: usize,
    width: usize,
) -> Decision {
    let full = slots.len() >= limit;
    let mut spare = None;
    let mut idle = None;
    let mut draining = false;
    for (i, slot) in slots.enumerate() {
        let available = !slot.retiring && slot.same_route && slot.active < width;
        if slot.affinity {
            return if available {
                Decision::Use(i)
            } else if !slot.same_route && !slot.retiring {
                Decision::Retire(i)
            } else {
                Decision::Wait
            };
        }
        if available && spare.is_none() {
            spare = Some(i);
        }
        if full && slot.active == 0 {
            draining |= slot.retiring;
            if idle.as_ref().is_none_or(|(_, t)| &slot.last < t) {
                idle = Some((i, slot.last));
            }
        }
    }
    if let Some(i) = spare {
        Decision::Use(i)
    } else if !full {
        Decision::Launch
    } else if !draining && let Some((i, _)) = idle {
        Decision::Retire(i)
    } else {
        Decision::Wait
    }
}

#[path = "pool/host.rs"]
pub mod host;
#[path = "pool/route.rs"]
pub mod route;
#[path = "pool/state.rs"]
pub(crate) mod state;
#[cfg(target_arch = "wasm32")]
#[path = "pool/wasm.rs"]
mod wasm;

#[cfg(test)]
#[path = "pool/tests.rs"]
mod tests;

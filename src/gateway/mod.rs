//! Transport-independent, per-turn provider adapters, shared with the in-process
//! WebAssembly binding. Hosts own network I/O, secrets, tool permissions and retries.
pub mod chat;
pub mod effort;
pub mod messages;
#[cfg(not(target_arch = "wasm32"))]
fn opaque_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
#[cfg(target_arch = "wasm32")]
use crate::opaque_id;
pub mod failure;
pub mod responses;
mod route;
pub mod sse;
mod stream;
pub use route::{Auth, Protocol, Route};
pub use stream::{Batch, Gateway};

/// Pacing for cumulative UTF-16 snapshots. Up to 20/s for ordinary replies,
/// then bound the publication rate by the size of the preceding transcript.
pub fn snapshot_interval_ms(units: u32) -> u32 {
    units.div_ceil(400).max(50)
}

#[cfg(test)]
mod tests;

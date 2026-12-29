//! Rust execution workers for authorized hosts. See docs/host-protocol.md.
mod acp;
#[cfg(feature = "acp-v2")]
mod acp2;
mod acp_events;
mod acp_options;
mod acp_transport;
mod attachments;
mod bridge;
mod catalog;
mod codex;
pub mod config;
pub mod context;
pub mod decisions;
pub mod evidence;
pub mod gateway;
pub mod host;
mod mcp;
pub mod model;
mod native;
mod plan;
pub mod policy;
pub mod process;
pub mod prompt;
mod prompt_injection;
pub mod protocol;
pub mod recovery;
mod runtime;
pub mod server;
mod session;
mod steering;
mod wire;
mod workspace;

pub mod driver;
mod extension_catalog;
mod extension_store;
mod extensions;
pub mod relay;

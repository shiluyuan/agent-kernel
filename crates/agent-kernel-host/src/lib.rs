//! Optional, single-domain native Agent Kernel Host.
//!
//! Use [AgentApp] directly, or serve the same runtime via [service] or [http].
//! The independent Worker crate has no dependency on this crate or its store.
pub mod app;
pub mod ag_ui;
pub mod capability;
pub mod client;
pub mod continuation;
pub mod definition;
pub mod delegation;
pub mod hooks;
pub mod http;
pub mod kernel;
pub mod lease;
pub mod lease_stdio;
pub mod portable;
pub mod profile;
pub mod receipts;
pub mod run_registry;
pub mod runtime;
pub mod runtime_service;
pub mod runtime_stdio;
pub mod service;
pub mod store;
pub mod turn;
pub mod workflow;

pub use runtime::AgentApp;
pub use runtime_service::{RuntimeHandle, RuntimeService, RuntimeWorker};

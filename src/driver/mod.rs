//! Protocol inventory, explicit probes, and the private Worker adapter SPI.
//! Existing Worker wire schemas and process ownership are unchanged.
mod connection;
pub(crate) use connection::Connection;

// Keep the pre-adapter public discovery API available for existing hosts.
// Execution itself is resolved by `crate::harness::registry`; these modules
// only expose passive registration and probe contracts.
pub mod probe;
pub mod registry;

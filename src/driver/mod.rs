//! Protocol inventory, explicit probes, and the private Worker adapter SPI.
//! Existing Worker wire schemas and process ownership are unchanged.
mod connection;
pub(crate) use connection::Connection;

pub(crate) async fn run_codex(
    session: &crate::session::Session,
    rpc: crate::native::Native,
) -> anyhow::Result<&'static str> {
    crate::codex::run(&Connection::new(session), rpc).await
}
pub mod probe;
pub mod registry;

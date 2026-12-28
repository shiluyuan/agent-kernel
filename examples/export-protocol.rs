//! Export build-independent contracts for SDKs without starting a worker.
fn main() {
    println!("{}", agent_kernel::protocol::manifest());
}

//! A private instance owns one projection or SDK execution. Stateless decisions
//! use a shared instance, without storing the request in the decision modules.
#[path = "../gateway/wasm.rs"]
pub mod wire;
pub(crate) use wire::opaque_id;
pub use wire::{gateway, provider};

// The embedded decision crate does not include the full Worker protocol
// module. Runtime-pool policy only needs the static driver lookup used for
// mode validation, so keep that boundary local and side-effect free.
pub mod protocol {
    pub use crate::decisions::assembly::{DRIVERS, DriverDescriptor};

    pub fn driver(backend: &str) -> Option<&'static DriverDescriptor> {
        DRIVERS.iter().find(|entry| entry.backend == backend)
    }
}

#[path = "../../src/policy/context.rs"]
pub mod context;
#[path = "../../src/policy/contracts.rs"]
pub mod contracts;
#[path = "../../src/decisions/mod.rs"]
pub mod decisions;
#[path = "../../src/policy/inventory.rs"]
pub mod inventory;
#[path = "../../src/policy/memory.rs"]
pub mod memory;
#[path = "../../src/policy/pool.rs"]
pub mod pool;
#[path = "../../src/policy/queue.rs"]
pub mod queue;
#[path = "../../src/policy/session.rs"]
pub mod session;
#[path = "../../src/policy/task.rs"]
pub mod task;
#[path = "../../src/policy/tool.rs"]
pub mod tool;

pub mod policy {
    pub use crate::wire::provider;
    pub use crate::{context, contracts, inventory, memory, pool, queue, session, task, tool};
}

use anyhow::{Result, bail};
use decisions::{capabilities, recall, routing, settlement};
use serde_json::Value;
use std::cell::RefCell;

#[derive(Default)]
struct Instance {
    buffer: Vec<u8>,
    // Runtime admission and lease state is portable. Keep it in both policy
    // profiles so a native/host build can manage runtimes without Node.js.
    manager: Option<decisions::manager::Manager>,
    ledger: Option<decisions::ledger::Ledger>,
    #[cfg(feature = "node")]
    lanes: Option<decisions::lanes::Lanes>,
    messages: Option<settlement::State>,
    #[cfg(feature = "node")]
    events: Option<decisions::telemetry::State>,
}
impl Instance {
    fn dispatch(&mut self) -> Result<Value> {
        let (domain, op, arg): (String, String, Value) = serde_json::from_slice(&self.buffer)?;
        match domain.as_str() {
            "settlement" => self
                .messages
                .get_or_insert_with(Default::default)
                .call(&op, arg),
            #[cfg(feature = "node")]
            "telemetry" => self
                .events
                .get_or_insert_with(Default::default)
                .call(&op, arg),
            #[cfg(feature = "node")]
            "provider" if op == "failure" => Ok(wire::gateway::failure::classify_error(
                arg["status"].as_u64().filter(|n| *n <= 599).unwrap_or(600) as u32,
                &arg["body"],
            )
            .into()),
            "manager" => self
                .manager
                .get_or_insert_with(Default::default)
                .call(&op, arg),
            #[cfg(feature = "host")]
            "inbox" => decisions::inbox::call(&op, arg),
            #[cfg(feature = "node")]
            "lanes" => self
                .lanes
                .get_or_insert_with(Default::default)
                .call(&op, arg),
            "ledger" => self
                .ledger
                .get_or_insert_with(Default::default)
                .call(&op, arg),
            #[cfg(feature = "node")]
            "transcript" => decisions::transcript::call(&op, arg),
            #[cfg(feature = "host")]
            "turns" => decisions::turns::call(&op, arg),
            #[cfg(feature = "host")]
            "projection" => decisions::projection::call(&op, arg),
            #[cfg(feature = "node")]
            "node" => decisions::node::call(&op, arg),
            #[cfg(feature = "host")]
            "storage" => decisions::storage::call(&op, arg),
            #[cfg(feature = "host")]
            "delivery" => decisions::delivery::call(&op, arg),
            #[cfg(feature = "host")]
            "workspace" => decisions::workspace::call(&op, arg),
            #[cfg(feature = "node")]
            "assembly" => decisions::assembly::call(&op, arg),
            "recall" => recall::call(&op, arg),
            "routing" => routing::call(&op, arg),
            #[cfg(feature = "host")]
            "recovery" => decisions::recovery::call(&op, arg),
            "capabilities" => capabilities::call(&op, arg),
            _ => bail!("invalid decision"),
        }
    }
}
thread_local! {
    static INSTANCE:RefCell<Instance>=RefCell::default();
}

#[unsafe(no_mangle)]
pub extern "C" fn decision_input(len: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|s| {
        if len > 32 * 1024 * 1024 {
            return std::ptr::null_mut();
        }
        s.buffer.resize(len, 0);
        s.buffer.as_mut_ptr()
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn decision_run() -> *const u8 {
    INSTANCE.with_borrow_mut(|s| {
        let result = s.dispatch();
        s.buffer.clear();
        match result {
            Ok(v) if serde_json::to_writer(&mut s.buffer, &v).is_ok() => s.buffer.as_ptr(),
            _ => std::ptr::null(),
        }
    })
}
#[unsafe(no_mangle)]
pub extern "C" fn decision_length() -> usize {
    INSTANCE.with_borrow(|s| s.buffer.len())
}

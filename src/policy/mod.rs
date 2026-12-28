//! Decisions shared by native hosts and in-process SDK policy modules.
//! No I/O, process handles, credentials or application callbacks.
pub mod context;
pub mod pool;
pub mod session;

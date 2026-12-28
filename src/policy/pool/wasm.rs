//! One instance per JS pool. Neither keys nor memory views escape a submission.
use super::host::{Action, HostPool, Key, Limits, Request};
use std::cell::{Cell, RefCell};

thread_local! {
    static KEYS: RefCell<[Key; 3]> = const { RefCell::new([[0; 32]; 3]) };
    static POOL: RefCell<Option<HostPool>> = const { RefCell::new(None) };
    static TARGET: Cell<i32> = const { Cell::new(0) };
}

fn with_pool<R>(f: impl FnOnce(&mut HostPool) -> R) -> R {
    POOL.with_borrow_mut(|pool| f(pool.as_mut().expect("initialized pool")))
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_init(
    workers: usize,
    active: usize,
    per_owner: usize,
    pending: usize,
    uses: usize,
    idle_ms: u32,
    wait_ms: u32,
) {
    POOL.set(Some(HostPool::new(Limits {
        workers,
        active,
        per_owner,
        pending,
        uses,
        idle_ms: idle_ms.into(),
        wait_ms: wait_ms.into(),
    })));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_keys() -> *mut u8 {
    KEYS.with(|k| k.as_ptr().cast())
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_submit(ticket: u32, width: usize, ephemeral: bool, now: f64) {
    let [owner, session, route] = KEYS.take();
    with_pool(|p| {
        p.submit(
            Request {
                ticket,
                owner,
                session,
                route,
                width,
                ephemeral,
            },
            now as u64,
        )
    });
}

// Returns the affected ticket (or the retiring slot), zero if no work remains.
// A positive target is the slot to open. A new slot uses its first ticket as ID.
#[unsafe(no_mangle)]
pub extern "C" fn pool_poll(now: f64) -> u32 {
    let (id, target) = match with_pool(|p| p.poll(now as u64)) {
        Some(Action::Grant { ticket, slot }) => (ticket, slot as i32),
        Some(Action::Busy(id)) => (id, -2),
        Some(Action::Retire(id)) => (id, -1),
        None => (0, 0),
    };
    TARGET.set(target);
    id
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_target() -> i32 {
    TARGET.get()
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_next_ms(now: f64) -> i32 {
    with_pool(|p| p.next_delay(now as u64)).map_or(-1, |ms| ms as i32)
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_cancel(ticket: u32) {
    with_pool(|p| p.cancel(ticket));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_release(ticket: u32, now: f64) {
    with_pool(|p| p.release(ticket, now as u64));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_retire(slot: u32) {
    with_pool(|p| p.retire(slot));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_exit(slot: u32) {
    with_pool(|p| p.exited(slot));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_retiring(slot: u32) -> bool {
    with_pool(|p| p.retiring(slot))
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_active() -> usize {
    with_pool(|p| p.active())
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_uses(id: u32) -> usize {
    with_pool(|p| p.uses(id))
}

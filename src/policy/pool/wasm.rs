//! One instance per JS pool. Neither keys nor memory views escape a submission.
use super::host::{HostPool, Key, Limits, Request};
use super::route::{self, Mode};
use super::state::Action;
use std::cell::{Cell, RefCell};

thread_local! {
    static KEYS: RefCell<[Key; 3]> = const { RefCell::new([[0; 32]; 3]) };
    static POOL: RefCell<Option<HostPool>> = const { RefCell::new(None) };
    static TARGET: Cell<i32> = const { Cell::new(0) };
    static STATS: Cell<[f64; 11]> = const { Cell::new([0.; 11]) };
}

fn with_pool<R>(f: impl FnOnce(&mut HostPool) -> R) -> R {
    POOL.with_borrow_mut(|pool| f(pool.as_mut().expect("initialized pool")))
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_mode(
    supported: usize,
    requested: usize,
    dynamic: bool,
    dsh: bool,
    steering: bool,
) -> i32 {
    let modes = [Mode::Ephemeral, Mode::Session, Mode::Shared];
    match (modes.get(supported), modes.get(requested)) {
        (Some(&max), Some(&mode)) => {
            route::resolve(max, mode, dynamic, dsh, steering).map_or(-1, |mode| mode as i32)
        }
        _ => -1,
    }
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

fn take_request(ticket: u32, width: usize, ephemeral: bool) -> Request {
    let [owner, session, route] = KEYS.take();
    Request {
        ticket,
        owner,
        session,
        route,
        width,
        ephemeral,
    }
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_submit(ticket: u32, width: usize, ephemeral: bool, now: f64) {
    let request = take_request(ticket, width, ephemeral);
    with_pool(|p| p.submit(request, now as u64));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_can_replace(width: usize, ephemeral: bool, now: f64) -> bool {
    // The host issues only positive signed 32-bit ticket numbers.
    let request = take_request(u32::MAX, width, ephemeral);
    with_pool(|p| p.can_replace(request, now as u64))
}

// Returns the affected ticket (or the retiring slot), zero if no work remains.
// A positive target is the slot to open. A new slot uses its first ticket as ID.
#[unsafe(no_mangle)]
pub extern "C" fn pool_poll(now: f64) -> u32 {
    let (id, target) = match with_pool(|p| p.poll_detailed(now as u64)) {
        Some(Action::Grant { job, slot }) => (job.ticket, slot as i32),
        Some(Action::Overflow(job)) => (job.ticket, -2),
        Some(Action::Timeout(job)) => (job.ticket, -3),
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
pub extern "C" fn pool_cancel(ticket: u32, now: f64) {
    with_pool(|p| p.cancel_at(ticket, now as u64));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_max_idle(max: usize) {
    with_pool(|p| p.set_max_idle(max));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_drain(now: f64) {
    with_pool(|p| p.drain(now as u64));
}

#[unsafe(no_mangle)]
pub extern "C" fn pool_last_wait_ms() -> f64 {
    with_pool(|p| p.last_wait_ms() as f64)
}

/// Copy the numeric snapshot immediately, before any other Wasm call.
#[unsafe(no_mangle)]
pub extern "C" fn pool_stats() -> *const f64 {
    let s = with_pool(|p| p.stats());
    STATS.set([
        s.active as f64,
        s.pending as f64,
        s.workers as f64,
        s.idle as f64,
        s.retiring as f64,
        u8::from(s.draining) as f64,
        s.queue.waited as f64,
        s.queue.total_wait_ms as f64,
        s.queue.max_wait_ms as f64,
        s.queue.timeouts as f64,
        s.queue.overflows as f64,
    ]);
    STATS.with(|cell| cell.as_ptr().cast())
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

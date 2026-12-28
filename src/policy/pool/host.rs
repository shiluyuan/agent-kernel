//! Owner-aware host adapter. The caller supplies monotonic milliseconds and
//! unique, nonzero tickets. No child process or credential enters this state.
use super::state::{self, Job, State};
pub use super::state::{Limits, QueueStats, Stats};

pub type Key = [u8; 32];

#[derive(Clone, Copy)]
pub struct Request {
    pub ticket: u32,
    pub owner: Key,
    pub session: Key,
    pub route: Key,
    pub width: usize,
    pub ephemeral: bool,
}

impl Job for Request {
    type Id = u32;
    type Owner = Key;
    type Session = Key;
    type Route = Key;
    type Time = u64;

    fn ticket(&self) -> u32 {
        self.ticket
    }
    fn owner(&self) -> &Key {
        &self.owner
    }
    fn session(&self) -> &Key {
        &self.session
    }
    fn route(&self) -> &Key {
        &self.route
    }
    fn width(&self) -> usize {
        self.width
    }
    fn ephemeral(&self) -> bool {
        self.ephemeral
    }
    fn idle_until(last: u64, ms: u64) -> u64 {
        last.saturating_add(ms)
    }
    fn elapsed_ms(now: u64, deadline: u64, budget: u64) -> u64 {
        now.saturating_sub(deadline.saturating_sub(budget))
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Grant { ticket: u32, slot: u32 },
    Busy(u32),
    Retire(u32),
}

pub struct HostPool(State<Request>);

impl HostPool {
    pub fn new(limits: Limits) -> Self {
        Self(State::new(limits))
    }

    /// Drain poll() after each submit, even if the queue limit is zero.
    pub fn submit(&mut self, request: Request, now: u64) {
        self.0
            .submit(request, now.saturating_add(self.0.limits.wait_ms));
    }

    /// Simulate release and re-admission using a new unique ticket. No
    /// reservations or mutations are made. Submission always rechecks.
    pub fn can_replace(&self, request: Request, now: u64) -> bool {
        self.0.can_replace(request, now)
    }

    /// Legacy untimed withdrawal. Use cancel_at to account for cancelled waits.
    pub fn cancel(&mut self, ticket: u32) {
        self.0.retain(None, |r| r.ticket != ticket);
    }

    pub fn cancel_at(&mut self, ticket: u32, now: u64) {
        self.0.retain(Some(now), |r| r.ticket != ticket);
    }

    pub fn stats(&self) -> Stats {
        self.0.stats()
    }

    pub fn last_wait_ms(&self) -> u64 {
        self.0.last_wait_ms
    }

    pub fn set_max_idle(&mut self, max: usize) {
        self.0.set_max_idle(max);
    }

    /// The caller stops submissions first, then settles pending tickets
    /// and releases active leases as their physical workers exit.
    pub fn drain(&mut self, now: u64) {
        self.0.drain(now).for_each(drop);
    }

    pub fn release(&mut self, ticket: u32, now: u64) {
        self.0.release(ticket, now);
    }

    pub fn retire(&mut self, id: u32) {
        if let Some(slot) = self.0.slots.iter_mut().find(|s| s.id == id) {
            slot.retiring = true;
        }
    }

    pub fn exited(&mut self, id: u32) {
        self.0.exited(id);
    }

    pub fn uses(&self, id: u32) -> usize {
        self.0
            .slots
            .iter()
            .find(|s| s.id == id)
            .map_or(0, |s| s.uses)
    }

    pub fn active(&self) -> usize {
        self.0.active()
    }

    pub fn retiring(&self, id: u32) -> bool {
        self.0.slots.iter().any(|s| s.id == id && s.retiring)
    }

    pub fn next_delay(&self, now: u64) -> Option<u64> {
        self.0.next_deadline().map(|due| due.saturating_sub(now))
    }

    // The Wasm adapter distinguishes timeout from overflow. Preserve the
    // public Rust Action::Busy shape for callers matching it exhaustively.
    pub(super) fn poll_detailed(&mut self, now: u64) -> Option<state::Action<Request>> {
        self.0.poll(now)
    }

    pub fn poll(&mut self, now: u64) -> Option<Action> {
        Some(match self.poll_detailed(now)? {
            state::Action::Grant { job, slot } => Action::Grant {
                ticket: job.ticket,
                slot,
            },
            state::Action::Timeout(job) | state::Action::Overflow(job) => Action::Busy(job.ticket),
            state::Action::Retire(id) => Action::Retire(id),
        })
    }
}

//! One admission state machine for the native server and the Wasm host.
//! Only adapters own process handles. A job's opaque reply endpoint is returned
//! unchanged with a grant or rejection. The policy never sends a reply.
use super::{Candidate, Decision, choose};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    hash::Hash,
};

#[derive(Clone)]
pub struct Limits {
    pub workers: usize,
    pub active: usize,
    pub per_owner: usize,
    pub pending: usize,
    pub uses: usize,
    pub idle_ms: u64,
    pub wait_ms: u64,
}

pub(crate) trait Job {
    type Id: Copy + Hash + Eq;
    type Owner: Clone + Hash + Eq;
    type Session: Clone + Hash + Eq;
    type Route: Clone + Eq;
    type Time: Copy + Ord;

    fn ticket(&self) -> Self::Id;
    fn owner(&self) -> &Self::Owner;
    fn session(&self) -> &Self::Session;
    fn route(&self) -> &Self::Route;
    fn width(&self) -> usize;
    fn ephemeral(&self) -> bool;
    fn idle_until(last: Self::Time, ms: u64) -> Self::Time;
    fn elapsed_ms(now: Self::Time, deadline: Self::Time, budget: u64) -> u64;
}

#[derive(Clone)]
pub(crate) struct Slot<J: Job> {
    pub id: J::Id,
    route: J::Route,
    affinity: HashSet<J::Session>,
    pub active: usize,
    pub uses: usize,
    pub retiring: bool,
    pub last: J::Time,
}

impl<J: Job> Slot<J> {
    pub fn idle(&self) -> bool {
        self.active == 0 && !self.retiring
    }
}

#[derive(Clone)]
struct Lease<J: Job> {
    owner: J::Owner,
    session: J::Session,
    slot: J::Id,
}

pub(crate) enum Action<J: Job> {
    Grant { job: J, slot: J::Id },
    Timeout(J),
    Overflow(J),
    Retire(J::Id),
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct QueueStats {
    pub waited: u64,
    pub total_wait_ms: u64,
    pub max_wait_ms: u64,
    pub timeouts: u64,
    pub overflows: u64,
}

#[derive(Clone, Copy, Default, Debug, PartialEq, Eq)]
#[cfg_attr(
    not(target_arch = "wasm32"),
    derive(serde::Serialize),
    serde(rename_all = "camelCase")
)]
pub struct Stats {
    pub active: usize,
    pub pending: usize,
    pub workers: usize,
    pub idle: usize,
    pub retiring: usize,
    pub draining: bool,
    pub queue: QueueStats,
}

#[derive(Clone)]
struct Pending<J: Job> {
    job: J,
    deadline: J::Time,
    waited: bool,
}

impl QueueStats {
    fn record<J: Job>(&mut self, p: &Pending<J>, now: J::Time, budget: u64) -> u64 {
        // Count only completed waits. An immediate grant or overflow never
        // enters the backlog, regardless of time spent in the host transport.
        if !p.waited && now < p.deadline {
            return 0;
        }
        let ms = J::elapsed_ms(now, p.deadline, budget);
        self.waited += 1;
        self.total_wait_ms = self.total_wait_ms.saturating_add(ms);
        self.max_wait_ms = self.max_wait_ms.max(ms);
        ms
    }
}

#[derive(Clone)]
pub(crate) struct State<J: Job> {
    pub limits: Limits,
    pub slots: Vec<Slot<J>>,
    queue: VecDeque<Pending<J>>,
    max_idle: usize,
    draining: bool,
    counters: QueueStats,
    pub last_wait_ms: u64,
    // New arrivals do not unblock previously examined requests. Release and
    // physical exit both restart the scan. Timeout always checks the whole
    // range of deadlines, including the blocked prefix.
    blocked: usize,
    ordered: bool,
    leases: HashMap<J::Id, Lease<J>>,
    owners: HashMap<J::Owner, usize>,
    sessions: HashMap<J::Session, J::Id>,
}

impl<J: Job> State<J> {
    pub fn new(limits: Limits) -> Self {
        Self {
            max_idle: limits.workers,
            limits,
            draining: false,
            counters: QueueStats::default(),
            last_wait_ms: 0,
            slots: Vec::new(),
            queue: VecDeque::new(),
            blocked: 0,
            ordered: true,
            leases: HashMap::new(),
            owners: HashMap::new(),
            sessions: HashMap::new(),
        }
    }

    pub fn stats(&self) -> Stats {
        Stats {
            active: self.active(),
            pending: self.queue.len(),
            workers: self.slots.len(),
            idle: self.slots.iter().filter(|s| s.idle()).count(),
            retiring: self.slots.iter().filter(|s| s.retiring).count(),
            draining: self.draining,
            queue: self.counters,
        }
    }

    pub fn set_max_idle(&mut self, max: usize) {
        self.max_idle = max.min(self.limits.workers);
    }

    /// Only simulate at a full queue boundary. A free pending slot always
    /// allows submission. A simulation must also honor earlier eligible jobs.
    pub fn can_replace(&self, job: J, now: J::Time) -> bool
    where
        J: Clone,
    {
        if self.draining {
            return false;
        }
        if self.queue.len() < self.limits.pending {
            return true;
        }
        let mut trial = self.clone();
        trial.release_session(job.session(), now);
        let ticket = job.ticket();
        let deadline = J::idle_until(now, self.limits.wait_ms);
        trial.submit(job, deadline);
        while let Some(action) = trial.poll(now) {
            match action {
                Action::Grant { job, .. } if job.ticket() == ticket => return true,
                Action::Timeout(job) | Action::Overflow(job) if job.ticket() == ticket => {
                    return false;
                }
                _ => {}
            }
        }
        true
    }

    pub fn submit(&mut self, job: J, deadline: J::Time) {
        // The host submits in clock order. Concurrent native senders can
        // arrive out of order; in that case the head may expire last.
        self.ordered = match self.queue.back() {
            None => true,
            Some(last) => self.ordered && last.deadline <= deadline,
        };
        self.queue.push_back(Pending {
            job,
            deadline,
            waited: false,
        });
    }

    pub fn retain(&mut self, now: Option<J::Time>, mut keep: impl FnMut(&J) -> bool) {
        let mut index = 0;
        let blocked = self.blocked;
        self.queue.retain(|p| {
            let retained = keep(&p.job);
            if !retained && let Some(now) = now {
                self.counters.record(p, now, self.limits.wait_ms);
            }
            if !retained && index < blocked {
                self.blocked -= 1;
            }
            index += 1;
            retained
        });
    }

    pub fn drain(&mut self, now: J::Time) -> impl Iterator<Item = (J, u64)> + '_ {
        self.draining = true;
        self.blocked = 0;
        for slot in &mut self.slots {
            slot.retiring = true;
        }
        let counters = &mut self.counters;
        let budget = self.limits.wait_ms;
        self.queue.drain(..).map(move |p| {
            let wait = counters.record(&p, now, budget);
            (p.job, wait)
        })
    }

    pub fn release_session(&mut self, session: &J::Session, now: J::Time) -> Option<&mut Slot<J>> {
        let ticket = *self.sessions.get(session)?;
        self.release(ticket, now)
    }

    pub fn release(&mut self, ticket: J::Id, now: J::Time) -> Option<&mut Slot<J>> {
        let lease = self.leases.remove(&ticket)?;
        self.blocked = 0;
        self.sessions.remove(&lease.session);
        let count = self.owners.get_mut(&lease.owner).expect("active owner");
        *count -= 1;
        if *count == 0 {
            self.owners.remove(&lease.owner);
        }
        // A physical exit can precede release. Never touch a replacement slot.
        let slot = self.slots.iter_mut().find(|s| s.id == lease.slot)?;
        slot.active -= 1;
        slot.last = now;
        Some(slot)
    }

    pub fn exited(&mut self, id: J::Id) {
        self.slots.retain(|s| s.id != id);
        self.blocked = 0;
    }

    pub fn active(&self) -> usize {
        self.leases.len()
    }

    fn next_waiter(&self) -> Option<(usize, J::Time)> {
        if self.ordered {
            self.queue.front().map(|p| (0, p.deadline))
        } else {
            self.queue
                .iter()
                .enumerate()
                .map(|(i, p)| (i, p.deadline))
                .min_by_key(|&(_, due)| due)
        }
    }

    fn idle_deadlines(&self) -> impl Iterator<Item = (usize, J::Time)> + '_ {
        self.slots
            .iter()
            .enumerate()
            .filter(|(_, s)| s.idle())
            .map(|(i, s)| (i, J::idle_until(s.last, self.limits.idle_ms)))
    }

    pub fn next_deadline(&self) -> Option<J::Time> {
        self.idle_deadlines()
            .chain(self.next_waiter())
            .map(|(_, due)| due)
            .min()
    }

    pub fn poll(&mut self, now: J::Time) -> Option<Action<J>> {
        if let Some((index, due)) = self.next_waiter()
            && due <= now
        {
            self.blocked -= usize::from(index < self.blocked);
            let p = self.queue.remove(index).expect("expired job");
            self.counters.timeouts += 1;
            self.last_wait_ms = self.counters.record(&p, now, self.limits.wait_ms);
            return Some(Action::Timeout(p.job));
        }
        let idle = self.slots.iter().enumerate().filter(|(_, s)| s.idle());
        let oldest = idle.clone().min_by_key(|(_, s)| s.last).map(|(i, _)| i);
        if let Some(i) = oldest
            && (J::idle_until(self.slots[i].last, self.limits.idle_ms) <= now
                || (self.slots.len() > self.max_idle && idle.count() > self.max_idle))
        {
            let slot = &mut self.slots[i];
            slot.retiring = true;
            return Some(Action::Retire(slot.id));
        }
        if self.active() < self.limits.active {
            // FIFO among eligible requests. A blocked owner cannot starve peers.
            for (i, pending) in self.queue.iter().enumerate().skip(self.blocked) {
                let job = &pending.job;
                if self.sessions.contains_key(job.session())
                    || self.owners.get(job.owner()).copied().unwrap_or(0) >= self.limits.per_owner
                {
                    continue;
                }
                let candidates = self.slots.iter().map(|s| Candidate {
                    affinity: s.affinity.contains(job.session()),
                    same_route: !job.ephemeral() && &s.route == job.route(),
                    active: s.active,
                    retiring: s.retiring,
                    last: s.last,
                });
                let slot = match choose(candidates, self.limits.workers, job.width()) {
                    Decision::Wait => continue,
                    // Retirement can only admit *after* physical exit. Never
                    // evict a healthy slot for an arrival we cannot queue.
                    Decision::Retire(_) if i >= self.limits.pending => continue,
                    Decision::Retire(j) => {
                        self.blocked = i;
                        self.slots[j].retiring = true;
                        return Some(Action::Retire(self.slots[j].id));
                    }
                    Decision::Use(j) => &mut self.slots[j],
                    Decision::Launch => {
                        self.slots.push(Slot {
                            id: job.ticket(),
                            route: job.route().clone(),
                            affinity: HashSet::new(),
                            active: 0,
                            uses: 0,
                            retiring: job.ephemeral(),
                            last: now,
                        });
                        self.slots.last_mut().expect("new slot")
                    }
                };
                slot.active += 1;
                slot.uses += 1;
                slot.retiring |= slot.uses >= self.limits.uses;
                slot.affinity.insert(job.session().clone());
                self.sessions.insert(job.session().clone(), job.ticket());
                *self.owners.entry(job.owner().clone()).or_default() += 1;
                self.leases.insert(
                    job.ticket(),
                    Lease {
                        owner: job.owner().clone(),
                        session: job.session().clone(),
                        slot: slot.id,
                    },
                );
                self.blocked = i;
                let p = self.queue.remove(i).expect("queued job");
                self.last_wait_ms = self.counters.record(&p, now, self.limits.wait_ms);
                return Some(Action::Grant {
                    job: p.job,
                    slot: slot.id,
                });
            }
        }
        // A zero-sized queue still permits immediate admission.
        self.blocked = self.queue.len().min(self.limits.pending);
        if self.queue.len() > self.limits.pending {
            self.counters.overflows += 1;
            self.last_wait_ms = 0;
            return self.queue.pop_back().map(|p| Action::Overflow(p.job));
        }
        // Only new arrivals need marking. Re-polling a blocked prefix is O(1).
        for pending in self.queue.iter_mut().rev().take_while(|p| !p.waited) {
            pending.waited = true;
        }
        None
    }
}

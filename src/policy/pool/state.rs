//! One admission state machine for the native server and the Wasm host.
//! Only adapters own process handles. A job's opaque reply endpoint is returned
//! unchanged with a grant or rejection. The policy never sends a reply.
use super::{Candidate, Decision, choose};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    hash::Hash,
};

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
}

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

pub(crate) struct State<J: Job> {
    pub limits: Limits,
    pub slots: Vec<Slot<J>>,
    queue: VecDeque<(J, J::Time)>,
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
            limits,
            slots: Vec::new(),
            queue: VecDeque::new(),
            blocked: 0,
            ordered: true,
            leases: HashMap::new(),
            owners: HashMap::new(),
            sessions: HashMap::new(),
        }
    }

    pub fn submit(&mut self, job: J, deadline: J::Time) {
        // The host submits in clock order. Concurrent native senders can
        // arrive out of order; in that case the head may expire last.
        self.ordered = match self.queue.back() {
            None => true,
            Some((_, last)) => self.ordered && *last <= deadline,
        };
        self.queue.push_back((job, deadline));
    }

    pub fn retain(&mut self, mut keep: impl FnMut(&J) -> bool) {
        let mut index = 0;
        let blocked = self.blocked;
        self.queue.retain(|(job, _)| {
            let retained = keep(job);
            if !retained && index < blocked {
                self.blocked -= 1;
            }
            index += 1;
            retained
        });
    }

    #[cfg(not(target_arch = "wasm32"))]
    pub fn drain(&mut self) -> impl Iterator<Item = J> + '_ {
        self.blocked = 0;
        self.queue.drain(..).map(|(job, _)| job)
    }

    #[cfg(not(target_arch = "wasm32"))]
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
            self.queue.front().map(|(_, due)| (0, *due))
        } else {
            self.queue
                .iter()
                .enumerate()
                .map(|(i, (_, due))| (i, *due))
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
            return self
                .queue
                .remove(index)
                .map(|(job, _)| Action::Timeout(job));
        }
        let expired = self.idle_deadlines().find(|&(_, due)| due <= now);
        if let Some((i, _)) = expired {
            let slot = &mut self.slots[i];
            slot.retiring = true;
            return Some(Action::Retire(slot.id));
        }
        if self.active() < self.limits.active {
            // FIFO among eligible requests. A blocked owner cannot starve peers.
            for (i, (job, _)) in self.queue.iter().enumerate().skip(self.blocked) {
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
                let (job, _) = self.queue.remove(i).expect("queued job");
                return Some(Action::Grant { job, slot: slot.id });
            }
        }
        // A zero-sized queue still permits immediate admission.
        self.blocked = self.queue.len().min(self.limits.pending);
        if self.queue.len() > self.limits.pending {
            return self.queue.pop_back().map(|(job, _)| Action::Overflow(job));
        }
        None
    }
}

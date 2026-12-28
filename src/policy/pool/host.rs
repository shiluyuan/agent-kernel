//! Owner-aware host admission. The host supplies monotonic time (milliseconds)
//! and unique, nonzero tickets. No child process or credential enters this state.
use super::{Candidate, Decision, choose};
use std::collections::{HashMap, HashSet, VecDeque};

pub type Key = [u8; 32];

pub struct Limits {
    pub workers: usize,
    pub active: usize,
    pub per_owner: usize,
    pub pending: usize,
    pub uses: usize,
    pub idle_ms: u64,
    pub wait_ms: u64,
}

#[derive(Clone, Copy)]
pub struct Request {
    pub ticket: u32,
    pub owner: Key,
    pub session: Key,
    pub route: Key,
    pub width: usize,
    pub ephemeral: bool,
}

struct Slot {
    id: u32,
    route: Key,
    affinity: HashSet<Key>,
    active: usize,
    uses: usize,
    retiring: bool,
    last: u64,
}

struct Lease {
    owner: Key,
    session: Key,
    slot: u32,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Grant { ticket: u32, slot: u32 },
    Busy(u32),
    Retire(u32),
}

pub struct HostPool {
    limits: Limits,
    slots: Vec<Slot>,
    queue: VecDeque<(Request, u64)>,
    // Leading requests already checked and blocked. Grants and retirement only
    // consume capacity. A release or physical exit can unblock any earlier
    // request, so both restart the FIFO scan. Deadlines always inspect the head.
    blocked: usize,
    leases: HashMap<u32, Lease>,
    owners: HashMap<Key, usize>,
    sessions: HashSet<Key>,
}

impl HostPool {
    pub fn new(limits: Limits) -> Self {
        Self {
            limits,
            slots: Vec::new(),
            queue: VecDeque::new(),
            blocked: 0,
            leases: HashMap::new(),
            owners: HashMap::new(),
            sessions: HashSet::new(),
        }
    }

    /// Drain poll() after each submit. A zero-sized queue still allows immediate admission.
    pub fn submit(&mut self, request: Request, now: u64) {
        self.queue
            .push_back((request, now.saturating_add(self.limits.wait_ms)));
    }

    pub fn cancel(&mut self, ticket: u32) {
        if let Some(i) = self.queue.iter().position(|(r, _)| r.ticket == ticket) {
            self.queue.remove(i);
            if i < self.blocked {
                self.blocked -= 1;
            }
        }
    }

    pub fn release(&mut self, ticket: u32, now: u64) {
        let Some(lease) = self.leases.remove(&ticket) else {
            return;
        };
        self.blocked = 0;
        self.sessions.remove(&lease.session);
        let count = self.owners.get_mut(&lease.owner).expect("active owner");
        *count -= 1;
        if *count == 0 {
            self.owners.remove(&lease.owner);
        }
        // An ephemeral child's OS exit can precede the close of its lease.
        if let Some(s) = self.slots.iter_mut().find(|s| s.id == lease.slot) {
            s.active -= 1;
            s.last = now;
        }
    }

    pub fn retire(&mut self, id: u32) {
        if let Some(slot) = self.slots.iter_mut().find(|s| s.id == id) {
            slot.retiring = true;
        }
    }

    pub fn exited(&mut self, id: u32) {
        self.slots.retain(|s| s.id != id);
        self.blocked = 0;
    }

    pub fn uses(&self, id: u32) -> usize {
        self.slots.iter().find(|s| s.id == id).map_or(0, |s| s.uses)
    }

    pub fn active(&self) -> usize {
        self.leases.len()
    }

    pub fn retiring(&self, id: u32) -> bool {
        self.slots.iter().any(|s| s.id == id && s.retiring)
    }

    fn idle_deadlines(&self) -> impl Iterator<Item = (u32, u64)> + '_ {
        self.slots
            .iter()
            .filter(|s| !s.retiring && s.active == 0)
            .map(|s| (s.id, s.last.saturating_add(self.limits.idle_ms)))
    }

    pub fn next_delay(&self, now: u64) -> Option<u64> {
        self.idle_deadlines()
            .map(|(_, due)| due)
            .chain(self.queue.front().map(|&(_, due)| due))
            .min()
            .map(|due| due.saturating_sub(now))
    }

    pub fn poll(&mut self, now: u64) -> Option<Action> {
        if let Some(&(request, due)) = self.queue.front()
            && due <= now
        {
            self.queue.pop_front();
            self.blocked = self.blocked.saturating_sub(1);
            return Some(Action::Busy(request.ticket));
        }
        let expired = self.idle_deadlines().find(|&(_, due)| due <= now);
        if let Some((id, _)) = expired {
            self.retire(id);
            return Some(Action::Retire(id));
        }
        if self.leases.len() < self.limits.active {
            // FIFO among eligible requests. A blocked owner cannot starve peers.
            for (i, &(r, _)) in self.queue.iter().enumerate().skip(self.blocked) {
                if self.sessions.contains(&r.session)
                    || self.owners.get(&r.owner).copied().unwrap_or(0) >= self.limits.per_owner
                {
                    continue;
                }
                let candidates = self.slots.iter().map(|s| Candidate {
                    affinity: s.affinity.contains(&r.session),
                    same_route: s.route == r.route,
                    active: s.active,
                    retiring: s.retiring,
                    last: s.last,
                });
                let decision = choose(candidates, self.limits.workers, r.width);
                let slot = match decision {
                    Decision::Wait => continue,
                    Decision::Retire(j) => {
                        self.blocked = i;
                        self.slots[j].retiring = true;
                        return Some(Action::Retire(self.slots[j].id));
                    }
                    Decision::Use(j) => &mut self.slots[j],
                    Decision::Launch => {
                        self.slots.push(Slot {
                            id: r.ticket,
                            route: r.route,
                            affinity: HashSet::new(),
                            active: 0,
                            uses: 0,
                            retiring: r.ephemeral,
                            last: now,
                        });
                        self.slots.last_mut().expect("new slot")
                    }
                };
                slot.active += 1;
                slot.uses += 1;
                slot.retiring |= slot.uses >= self.limits.uses;
                slot.affinity.insert(r.session);
                self.blocked = i;
                self.queue.remove(i);
                self.sessions.insert(r.session);
                *self.owners.entry(r.owner).or_default() += 1;
                self.leases.insert(
                    r.ticket,
                    Lease {
                        owner: r.owner,
                        session: r.session,
                        slot: slot.id,
                    },
                );
                return Some(Action::Grant {
                    ticket: r.ticket,
                    slot: slot.id,
                });
            }
        }
        // Overflow removes the newest ticket. Never skip a future arrival
        // that takes its place, including when no backlog is allowed.
        self.blocked = self.queue.len().min(self.limits.pending);
        if self.queue.len() > self.limits.pending {
            return self.queue.pop_back().map(|(r, _)| Action::Busy(r.ticket));
        }
        None
    }
}

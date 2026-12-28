use super::{Limits, Permit, Pool, Release, Request, memory};
use anyhow::{Result, anyhow, ensure};
use serde_json::Value;
use std::{
    collections::{HashSet, VecDeque},
    time::Duration,
};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{Instant, sleep_until},
};

struct Slot {
    id: u64,
    key: Option<Value>,
    pool: Option<Pool>,
    // Retain affinity until shutdown is confirmed. In particular, DSH may
    // still hold an exclusive write handle after a single run has ended.
    affinity: HashSet<String>,
    active: usize,
    uses: usize,
    last: Instant,
    retiring: bool,
    draining: bool,
}

struct Scheduler {
    limits: Limits,
    slots: Vec<Slot>,
    next: u64,
    active: HashSet<String>,
    pending: VecDeque<Request>,
    releases: mpsc::UnboundedSender<Release>,
    draining: JoinSet<(u64, bool)>,
    failed: bool,
    samples: JoinSet<memory::Samples>,
    next_sample: Option<Instant>,
}

impl Scheduler {
    fn new(limits: Limits, releases: mpsc::UnboundedSender<Release>) -> Self {
        Self {
            limits,
            slots: Vec::new(),
            next: 0,
            active: HashSet::new(),
            pending: VecDeque::new(),
            releases,
            draining: JoinSet::new(),
            failed: false,
            samples: JoinSet::new(),
            next_sample: None,
        }
    }

    fn assign(&mut self, r: &Request, now: Instant) -> Option<Permit> {
        if self.active.len() >= self.limits.max_active || self.active.contains(&r.session) {
            return None;
        }
        let matching =
            |s: &Slot| !s.retiring && s.active < r.width && s.key.is_some() && s.key == r.key;
        let slot = if let Some(s) = self
            .slots
            .iter_mut()
            .find(|s| s.affinity.contains(&r.session))
        {
            if s.key != r.key {
                s.retiring = true;
            }
            if !matching(s) {
                return None;
            }
            s
        } else if let Some(s) = self.slots.iter_mut().find(|s| matching(s)) {
            s
        } else {
            if self.slots.len() >= self.limits.max_workers {
                if !self.slots.iter().any(|s| s.retiring && s.active == 0)
                    && let Some(idle) = self
                        .slots
                        .iter_mut()
                        .filter(|s| s.active == 0)
                        .min_by_key(|s| s.last)
                {
                    idle.retiring = true;
                }
                return None;
            }
            self.next += 1;
            let pool = r
                .key
                .as_ref()
                .map(|_| Pool::new(r.shared, r.width).expect("validated capacity"));
            self.slots.push(Slot {
                id: self.next,
                pool,
                key: r.key.clone(),
                affinity: HashSet::new(),
                active: 0,
                uses: 0,
                last: now,
                retiring: r.key.is_none(),
                draining: false,
            });
            self.slots.last_mut().unwrap()
        };
        slot.active += 1;
        slot.uses += 1;
        slot.retiring |= slot.uses >= self.limits.max_uses;
        slot.affinity.insert(r.session.clone());
        self.active.insert(r.session.clone());
        Some(Permit {
            pool: slot.pool.clone(),
            release: Some(Release {
                id: slot.id,
                session: r.session.clone(),
                clean: true,
            }),
            tx: self.releases.clone(),
        })
    }

    fn release(&mut self, r: Release) {
        let slot = self
            .slots
            .iter_mut()
            .find(|s| s.id == r.id)
            .expect("active slot");
        self.active.remove(&r.session);
        slot.active -= 1;
        slot.last = Instant::now();
        if r.clean && self.limits.idle_rss_mib != 0 && slot.active == 0 && !slot.retiring {
            // Coalesce bursts of releases. Only one blocking scan may run,
            // and a fresh release never moves an earlier deadline back.
            let due = slot.last + Duration::from_millis(100);
            self.next_sample = Some(self.next_sample.map_or(due, |prior| prior.min(due)));
        }
        if !r.clean {
            slot.retiring = true;
            // A pooled cancellation can be unconfirmed until the other lanes
            // finish. The final shutdown determines whether reuse is safe.
            if slot.pool.is_none() {
                self.failed = true;
            }
        }
    }

    fn idle_lru(&mut self) -> Vec<&mut Slot> {
        let mut idle: Vec<_> = self
            .slots
            .iter_mut()
            .filter(|s| s.active == 0 && !s.retiring)
            .collect();
        idle.sort_unstable_by_key(|s| (s.last, s.id));
        idle
    }

    fn memory_deadline(&mut self, now: Instant) -> Option<Instant> {
        let due = self.next_sample?;
        if !self.samples.is_empty() {
            return None;
        }
        if now < due {
            return Some(due);
        }
        let mut targets = Vec::new();
        for slot in &mut self.slots {
            if slot.active != 0 || slot.retiring {
                continue;
            }
            if let Some(leader) = slot.pool.as_ref().and_then(Pool::leader_identity) {
                targets.push(memory::Target {
                    slot: slot.id,
                    generation: slot.uses,
                    leader,
                });
            } else {
                slot.retiring = true;
            }
        }
        self.next_sample = if targets.is_empty() {
            None
        } else {
            self.samples
                .spawn_blocking(move || memory::sample(&targets));
            // Idle agents can continue allocating (e.g. a background MCP
            // subprocess). Re-sample without waiting for another turn.
            Some(now + Duration::from_secs(2))
        };
        None
    }

    fn apply_samples(&mut self, samples: memory::Samples) {
        let budget = self.limits.idle_rss_mib * 1024;
        let mut idle = self.idle_lru();
        let mut total = 0_u128;
        for slot in &mut idle {
            // Ignore any engine reused or replaced while /proc was read.
            match samples.get(&(slot.id, slot.uses)) {
                Some(Some(kib)) => total += u128::from(*kib),
                Some(None) => slot.retiring = true,
                None => (),
            }
        }
        for slot in idle {
            if total <= u128::from(budget) {
                break;
            }
            if let Some(Some(kib)) = samples.get(&(slot.id, slot.uses)) {
                total -= u128::from(*kib);
                slot.retiring = true;
            }
        }
    }

    fn schedule(&mut self, stopping: bool) -> Option<Instant> {
        let now = Instant::now();
        let ttl = Duration::from_millis(self.limits.idle_ms);
        for s in &mut self.slots {
            s.retiring |= stopping
                || (s.active == 0 && now >= s.last + ttl)
                || s.pool.as_ref().is_some_and(|p| *p.retired.borrow());
        }
        if let Some(max) = self.limits.max_idle_workers
            && self.slots.len() > max
        {
            let idle = self.idle_lru();
            let excess = idle.len().saturating_sub(max);
            for slot in idle.into_iter().take(excess) {
                slot.retiring = true;
            }
        }
        // FIFO among eligible sessions. A busy engine never blocks another key.
        let mut deadline = None;
        for _ in 0..self.pending.len() {
            let request = self.pending.pop_front().unwrap();
            if request.reply.is_closed() {
                continue;
            }
            let answer = if stopping {
                Err(anyhow!("server draining"))
            } else if now >= request.deadline {
                Err(anyhow!("runtime admission timeout"))
            } else if let Some(permit) = self.assign(&request, now) {
                Ok(permit)
            } else {
                deadline = Some(request.deadline.min(deadline.unwrap_or(request.deadline)));
                self.pending.push_back(request);
                continue;
            };
            let _ = request.reply.send(answer);
        }
        while self.pending.len() > self.limits.max_pending {
            let _ = self
                .pending
                .pop_back()
                .unwrap()
                .reply
                .send(Err(anyhow!("backpressure")));
        }
        if let Some(due) = self.memory_deadline(now) {
            deadline = Some(due.min(deadline.unwrap_or(due)));
        }
        for slot in &mut self.slots {
            if slot.active != 0 || slot.draining {
                continue;
            }
            if slot.retiring {
                let pool = slot.pool.take();
                let id = slot.id;
                slot.draining = true;
                self.draining.spawn(async move {
                    let clean = match pool {
                        Some(p) => p.shutdown().await,
                        None => true,
                    };
                    (id, clean)
                });
            } else {
                let expiry = slot.last + ttl;
                deadline = Some(expiry.min(deadline.unwrap_or(expiry)));
            }
        }
        deadline
    }
}

pub(super) async fn run(
    limits: Limits,
    mut requests: mpsc::Receiver<Request>,
    retired: watch::Sender<bool>,
) -> Result<()> {
    let (releases, mut returned) = mpsc::unbounded_channel();
    let mut state = Scheduler::new(limits, releases);
    let mut stopping = false;
    loop {
        if state.failed && !stopping {
            requests.close();
            // Closing a receiver does not reject the messages it already
            // buffered. Resolve these before waiting on any active siblings.
            while let Ok(request) = requests.try_recv() {
                let _ = request.reply.send(Err(anyhow!("server draining")));
            }
            retired.send_replace(true);
            stopping = true;
        }
        let deadline = state.schedule(stopping);
        if stopping && state.slots.is_empty() {
            break;
        }
        tokio::select! {
            biased;
            Some(release) = returned.recv() => state.release(release),
            Some(done) = state.draining.join_next(), if !state.draining.is_empty() => {
                let (id, clean) = done?;
                state.failed |= !clean;
                state.slots.retain(|s| s.id != id);
            }
            Some(sample) = state.samples.join_next(), if !state.samples.is_empty() => {
                state.apply_samples(sample?);
            }
            _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {}
            request = requests.recv(), if !stopping => match request {
                Some(req) => state.pending.push_back(req),
                None => stopping = true,
            },
        }
    }
    ensure!(!state.failed, "runtime cleanup unconfirmed");
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::{sync::oneshot, time::timeout};

    fn submit(tx: &mpsc::Sender<Request>, session: &str) -> oneshot::Receiver<Result<Permit>> {
        let (reply, receive) = oneshot::channel();
        tx.try_send(Request {
            session: session.into(),
            shared: false,
            key: None,
            width: 1,
            deadline: Instant::now() + Duration::from_secs(20),
            reply,
        })
        .unwrap();
        receive
    }

    #[test]
    fn memory_pressure_retires_only_idle_engines_from_the_sampled_generation() {
        let mut state = Scheduler::new(
            Limits {
                idle_rss_mib: 1,
                ..Limits::default()
            },
            mpsc::unbounded_channel().0,
        );
        let now = Instant::now();
        for id in [1, 2, 3, 4, 5] {
            state.slots.push(Slot {
                id,
                key: None,
                pool: None,
                affinity: HashSet::new(),
                active: usize::from(id == 1),
                uses: if id == 2 { 2 } else { 1 },
                last: now + Duration::from_millis(id),
                retiring: false,
                draining: false,
            });
        }
        state.apply_samples(memory::Samples::from([
            ((1, 1), Some(9000)), // busy
            ((2, 1), None),       // late result after reuse
            ((3, 1), Some(1)),    // evict oldest to reach exactly the limit
            ((4, 1), Some(1024)),
            ((5, 1), None), // disappeared from /proc
        ]));
        let retired: Vec<_> = state
            .slots
            .iter()
            .filter(|s| s.retiring)
            .map(|s| s.id)
            .collect();
        assert_eq!(retired, [3, 5]);
    }

    #[tokio::test]
    async fn failed_exit_rejects_pending_and_buffered_before_siblings_drain() {
        let limits = Limits {
            max_workers: 2,
            max_active: 2,
            ..Limits::default()
        };
        let (tx, rx) = mpsc::channel(16);
        let retired = watch::channel(false).0;
        let driver = tokio::spawn(run(limits, rx, retired.clone()));
        let one = submit(&tx, "one").await.unwrap().unwrap();
        let two = submit(&tx, "two").await.unwrap().unwrap();
        let waiting = submit(&tx, "waiting");
        tokio::task::yield_now().await;
        let incoming = submit(&tx, "incoming");
        one.finish(false);
        for result in [waiting, incoming] {
            let outcome = timeout(Duration::from_secs(1), result)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(outcome.err().unwrap().to_string(), "server draining");
        }
        assert!(*retired.borrow());
        assert!(!driver.is_finished());
        two.finish(true);
        assert!(driver.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn dropped_waiter_or_unused_permit_cannot_leak_an_engine_slot() {
        let limits = Limits {
            max_workers: 1,
            max_active: 1,
            ..Limits::default()
        };
        let (tx, rx) = mpsc::channel(16);
        let driver = tokio::spawn(run(limits, rx, watch::channel(false).0));
        let first = submit(&tx, "one").await.unwrap().unwrap();
        drop(submit(&tx, "dropped"));
        let last = submit(&tx, "one");
        drop(first);
        timeout(Duration::from_secs(1), last)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
            .finish(true);
        drop(tx);
        driver.await.unwrap().unwrap();
    }
}

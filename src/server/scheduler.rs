use super::{Limits, Permit, Pool, Release, Request};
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
    rss_kib: Option<u64>,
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
    samples: JoinSet<(u64, usize, Option<u64>)>,
}

impl Scheduler {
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
                rss_kib: None,
            });
            self.slots.last_mut().unwrap()
        };
        slot.rss_kib = None;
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
        if r.clean
            && self.limits.idle_rss_mib != 0
            && slot.active == 0
            && !slot.retiring
            && let Some(pid) = slot.pool.as_ref().and_then(Pool::leader)
        {
            let (id, generation) = (slot.id, slot.uses);
            // Never let a backlog of /proc scans accumulate on a busy host.
            if self.samples.len() < self.limits.max_workers {
                self.samples
                    .spawn_blocking(move || (id, generation, super::memory::group_kib(pid)));
            } else {
                slot.retiring = true;
            }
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

    fn sample(&mut self, id: u64, generation: usize, rss: Option<u64>) {
        let Some(slot) = self
            .slots
            .iter_mut()
            .find(|s| s.id == id && s.uses == generation && s.active == 0 && !s.retiring)
        else {
            return; // This engine has already been reused or replaced.
        };
        slot.rss_kib = rss;
        slot.retiring |= rss.is_none();
        let mut idle: Vec<_> = self
            .slots
            .iter_mut()
            .filter(|s| !s.retiring && s.active == 0 && s.rss_kib.is_some())
            .collect();
        idle.sort_by_key(|s| s.last);
        let mut total: u64 = idle.iter().filter_map(|s| s.rss_kib).sum();
        for s in idle {
            if total <= self.limits.idle_rss_mib * 1024 {
                break;
            }
            s.retiring = true;
            total -= s.rss_kib.unwrap();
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
    let mut state = Scheduler {
        limits,
        slots: Vec::new(),
        next: 0,
        active: HashSet::new(),
        pending: VecDeque::new(),
        releases,
        draining: JoinSet::new(),
        failed: false,
        samples: JoinSet::new(),
    };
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
                let (id, generation, rss) = sample?;
                state.sample(id, generation, rss);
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

use super::{AdmissionFailure, Limits, Permit, Pool, Release, Request, Status, memory};
use crate::policy::pool::state::{self, Action, Job, Slot, State};
use anyhow::{Result, ensure};
use serde_json::Value;
use std::{collections::HashMap, time::Duration};
use tokio::{
    sync::{mpsc, watch},
    task::JoinSet,
    time::{Instant, sleep_until},
};

// One immutable owner per server. Keys have already been resolved by Rust,
// and request deadlines include time in the input channel.
struct Waiting {
    ticket: u64,
    request: Request,
}

impl Job for Waiting {
    type Id = u64;
    type Owner = ();
    type Session = String;
    type Route = Option<Value>;
    type Time = Instant;

    fn ticket(&self) -> u64 {
        self.ticket
    }
    fn owner(&self) -> &() {
        &()
    }
    fn session(&self) -> &String {
        &self.request.session
    }
    fn route(&self) -> &Option<Value> {
        &self.request.key
    }
    fn width(&self) -> usize {
        self.request.width
    }
    fn ephemeral(&self) -> bool {
        self.request.key.is_none()
    }
    fn idle_until(last: Instant, ms: u64) -> Instant {
        last + Duration::from_millis(ms)
    }
    fn elapsed_ms(now: Instant, deadline: Instant, budget: u64) -> u64 {
        now.saturating_duration_since(deadline - Duration::from_millis(budget))
            .as_millis() as u64
    }
}

struct Scheduler {
    limits: Limits,
    state: State<Waiting>,
    // Presence indicates an attached process slot. None is a short-lived
    // worker. Removing an entry starts shutdown; State retains affinity until
    // the OS exit has been confirmed.
    pools: HashMap<u64, Option<Pool>>,
    next: u64,
    releases: mpsc::UnboundedSender<Release>,
    draining: JoinSet<(u64, bool)>,
    failed: bool,
    samples: JoinSet<memory::Samples>,
    next_sample: Option<Instant>,
}

impl Scheduler {
    fn new(limits: Limits, releases: mpsc::UnboundedSender<Release>) -> Self {
        let mut state = State::new(state::Limits {
            workers: limits.max_workers,
            active: limits.max_active,
            per_owner: limits.max_active,
            pending: limits.max_pending,
            uses: limits.max_uses,
            idle_ms: limits.idle_ms,
            wait_ms: limits.wait_ms,
        });
        if let Some(max) = limits.max_idle_workers {
            state.set_max_idle(max);
        }
        Self {
            limits,
            state,
            pools: HashMap::new(),
            next: 0,
            releases,
            draining: JoinSet::new(),
            failed: false,
            samples: JoinSet::new(),
            next_sample: None,
        }
    }

    fn submit(&mut self, request: Request) {
        self.next += 1;
        let deadline = request.deadline;
        self.state.submit(
            Waiting {
                ticket: self.next,
                request,
            },
            deadline,
        );
    }

    fn grant(&mut self, job: Waiting, id: u64) {
        let r = job.request;
        if job.ticket == id {
            let pool = r
                .key
                .as_ref()
                .map(|_| Pool::new(r.shared, r.width).expect("validated capacity"));
            self.pools.insert(id, pool);
        }
        let permit = Permit {
            pool: self.pools[&id].clone(),
            release: Some(Release {
                id,
                session: r.session,
                clean: true,
            }),
            tx: self.releases.clone(),
        };
        // If the receiver disappeared, dropping its permit enqueues release.
        let _ = r.reply.send(Ok(permit));
    }

    fn release(&mut self, r: Release) {
        let slot = self
            .state
            .release_session(&r.session, Instant::now())
            .expect("active slot");
        assert_eq!(slot.id, r.id);
        if r.clean && self.limits.idle_rss_mib != 0 && slot.idle() {
            // Coalesce bursts of releases. Only one blocking scan may run,
            // and a fresh release never moves an earlier deadline back.
            let due = slot.last + Duration::from_millis(100);
            self.next_sample = Some(self.next_sample.map_or(due, |prior| prior.min(due)));
        }
        if !r.clean {
            slot.retiring = true;
            // A pooled cancellation can be unconfirmed until the other lanes
            // finish. The final shutdown determines whether reuse is safe.
            if self.pools[&r.id].is_none() {
                self.failed = true;
            }
        }
    }

    fn idle_lru(&mut self) -> Vec<&mut Slot<Waiting>> {
        let mut idle: Vec<_> = self.state.slots.iter_mut().filter(|s| s.idle()).collect();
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
        for slot in &mut self.state.slots {
            if !slot.idle() {
                continue;
            }
            if let Some(leader) = self.pools[&slot.id]
                .as_ref()
                .and_then(Pool::leader_identity)
            {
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
        for slot in &mut self.state.slots {
            slot.retiring |= stopping
                || self
                    .pools
                    .get(&slot.id)
                    .and_then(Option::as_ref)
                    .is_some_and(|p| *p.retired.borrow());
        }
        if stopping {
            for (job, wait_ms) in self.state.drain(now) {
                let _ = job.request.reply.send(Err(AdmissionFailure {
                    reason: "draining",
                    wait_ms,
                }
                .into()));
            }
        } else {
            self.state
                .retain(Some(now), |job| !job.request.reply.is_closed());
            while let Some(action) = self.state.poll(now) {
                let (job, reason) = match action {
                    Action::Grant { job, slot } => {
                        self.grant(job, slot);
                        continue;
                    }
                    // The slot stays in the state machine until shutdown completes.
                    Action::Retire(_) => continue,
                    Action::Timeout(job) => (job, "timeout"),
                    Action::Overflow(job) => (job, "overflow"),
                };
                let _ = job.request.reply.send(Err(AdmissionFailure {
                    reason,
                    wait_ms: self.state.last_wait_ms,
                }
                .into()));
            }
        }
        let sample = self.memory_deadline(now);
        for slot in &self.state.slots {
            if slot.retiring
                && slot.active == 0
                && let Some(pool) = self.pools.remove(&slot.id)
            {
                let id = slot.id;
                self.draining.spawn(async move {
                    let clean = match pool {
                        Some(p) => p.shutdown().await,
                        None => true,
                    };
                    (id, clean)
                });
            }
        }
        self.state.next_deadline().into_iter().chain(sample).min()
    }
}

pub(super) async fn run(
    limits: Limits,
    mut requests: mpsc::Receiver<Request>,
    retired: watch::Sender<bool>,
    status: Status,
) -> Result<()> {
    let (releases, mut returned) = mpsc::unbounded_channel();
    let mut scheduler = Scheduler::new(limits, releases);
    let mut stopping = false;
    let mut drain_requested = false;
    loop {
        if (scheduler.failed || drain_requested) && !stopping {
            requests.close();
            // Closing a receiver does not reject the messages it already
            // buffered. Resolve these before waiting on any active siblings.
            while let Ok(request) = requests.try_recv() {
                let _ = request.reply.send(Err(AdmissionFailure {
                    reason: "draining",
                    wait_ms: 0,
                }
                .into()));
            }
            retired.send_replace(true);
            stopping = true;
        }
        let deadline = scheduler.schedule(stopping);
        *status.snapshot.lock().expect("runtime stats") = scheduler.state.stats();
        if stopping && scheduler.state.slots.is_empty() {
            break;
        }
        tokio::select! {
            biased;
            _ = status.drain.notified(), if !stopping => drain_requested = true,
            Some(release) = returned.recv() => scheduler.release(release),
            _ = status.cancelled.notified() => {},
            Some(done) = scheduler.draining.join_next(), if !scheduler.draining.is_empty() => {
                let (id, clean) = done?;
                scheduler.failed |= !clean;
                scheduler.state.exited(id);
            }
            Some(sample) = scheduler.samples.join_next(), if !scheduler.samples.is_empty() => {
                scheduler.apply_samples(sample?);
            }
            _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {}
            request = requests.recv(), if !stopping => match request {
                Some(req) => scheduler.submit(req),
                None => stopping = true,
            },
        }
    }
    ensure!(!scheduler.failed, "runtime cleanup unconfirmed");
    Ok(())
}

#[cfg(test)]
mod tests;

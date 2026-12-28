//! Per-route provider admission. This module never dispatches or retries a call.
//! A permit is consumed exactly once. Its generation fences stale responses.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum Failure {
    InvalidRequest = 1,
    Auth,
    Quota,
    UnknownModel,
    Context,
    Rate,
    UnclassifiedLimit,
    Timeout,
    Server,
    Transport,
}

impl Failure {
    fn hard(self) -> bool {
        matches!(self, Self::Auth | Self::Quota | Self::UnclassifiedLimit)
    }

    fn temporary(self) -> bool {
        matches!(self, Self::Server | Self::Timeout | Self::Transport)
    }
}

/// The host extracts these facts locally. Never pass private provider bodies.
#[derive(Default)]
pub struct Hints {
    pub quota: bool,
    pub auth: bool,
    pub context: bool,
    pub model: bool,
    pub rate: bool,
    pub server: bool,
}

fn fixed(status: u32) -> Option<Failure> {
    match status {
        401 | 403 => Some(Failure::Auth),
        402 => Some(Failure::Quota),
        404 => Some(Failure::UnknownModel),
        _ => None,
    }
}

pub fn classify(status: u32, hints: Hints) -> Failure {
    use Failure::*;
    if let Some(failure) = fixed(status) {
        return failure;
    }
    match status {
        _ if hints.quota => Quota,
        _ if hints.auth => Auth,
        _ if hints.context => Context,
        _ if hints.model => UnknownModel,
        0 | 429 if hints.rate => Rate,
        429 => UnclassifiedLimit,
        408 | 504 => Timeout,
        500 | 502 | 503 | 529 => Server,
        0 if hints.server => Server,
        _ => InvalidRequest,
    }
}

#[derive(Debug)]
pub struct Permit {
    owner: std::sync::Arc<()>,
    epoch: u64,
    start: f64,
    probe: bool,
}

pub enum Outcome {
    Cancelled,
    Completed,
    Failed(Failure),
}

#[derive(Default)]
pub struct Circuit {
    owner: std::sync::Arc<()>,
    in_flight: u64,
    completed: u64,
    failed: u64,
    blocked: u64,
    elapsed: f64,
    consecutive: u64,
    epoch: u64,
    until: f64,
    opens: u32,
    probing: bool,
    last: Option<Failure>,
}

#[derive(Debug)]
pub struct Snapshot {
    pub in_flight: u64,
    pub completed: u64,
    pub failed: u64,
    pub blocked: u64,
    pub mean_ms: Option<f64>,
    pub consecutive: u64,
    pub retry_at: Option<f64>,
    pub last: Option<Failure>,
}

impl Circuit {
    pub fn snapshot(&self) -> Snapshot {
        let total = self.completed + self.failed;
        Snapshot {
            in_flight: self.in_flight,
            completed: self.completed,
            failed: self.failed,
            blocked: self.blocked,
            consecutive: self.consecutive,
            last: self.last,
            retry_at: (self.until != 0.0).then_some(self.until),
            mean_ms: (total != 0).then(|| (self.elapsed / total as f64).round()),
        }
    }

    pub fn admit(&mut self, now: f64) -> Result<Permit, Failure> {
        if self.probing || self.until > now {
            self.blocked += 1;
            return Err(self.last.expect("open circuit has a cause"));
        }
        self.probing = self.until != 0.0;
        self.in_flight += 1;
        Ok(Permit {
            owner: self.owner.clone(),
            epoch: self.epoch,
            start: now,
            probe: self.probing,
        })
    }

    /// On a route mismatch, return the permit so its actual owner can finish it.
    pub fn finish(
        &mut self,
        permit: Permit,
        now: f64,
        outcome: Outcome,
        retry_after_ms: f64,
    ) -> Result<(), Permit> {
        if !std::sync::Arc::ptr_eq(&self.owner, &permit.owner) {
            return Err(permit);
        }
        self.settle(permit, now, outcome, retry_after_ms);
        Ok(())
    }

    fn settle(&mut self, permit: Permit, now: f64, outcome: Outcome, retry_after_ms: f64) {
        self.in_flight -= 1;
        if permit.probe {
            self.probing = false;
        }
        if matches!(outcome, Outcome::Cancelled) {
            return;
        }
        self.elapsed += (now - permit.start).max(0.0);
        let failure = match outcome {
            Outcome::Completed => {
                self.completed += 1;
                if self.epoch == permit.epoch {
                    self.consecutive = 0;
                    self.until = 0.0;
                    self.opens = 0;
                    self.last = None;
                }
                return;
            }
            Outcome::Failed(failure) => failure,
            Outcome::Cancelled => unreachable!(),
        };
        self.failed += 1;
        if self.epoch != permit.epoch && (!failure.hard() || self.last.is_some_and(Failure::hard)) {
            return;
        }
        self.consecutive = if self.last == Some(failure)
            || failure.temporary() && self.last.is_some_and(Failure::temporary)
        {
            self.consecutive + 1
        } else {
            1
        };
        self.last = Some(failure);
        if failure.hard()
            || failure == Failure::Rate
            || failure.temporary()
                && (permit.probe || retry_after_ms > 0.0 || self.consecutive >= 3)
        {
            let base = if failure.hard() { 60_000_u64 } else { 2_000 };
            let backoff = (base << self.opens.min(6)).min(120_000);
            let delay = (backoff as f64).max(retry_after_ms.clamp(0.0, 300_000.0));
            self.until = self.until.max(now + delay);
            self.opens = self.opens.saturating_add(1);
            self.epoch += 1;
        } else if permit.probe {
            // A bad request specific to the probe does not imply a service outage.
            self.until = 0.0;
            self.opens = 0;
        }
    }
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::{cell::RefCell, collections::BTreeMap};

    #[derive(Default)]
    struct Route {
        circuit: Circuit,
        next: u64,
        permits: BTreeMap<u64, Permit>,
    }

    thread_local! {
        static ROUTE: RefCell<Route> = RefCell::default();
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn provider_fixed(status: u32) -> u8 {
        fixed(status).map_or(0, |code| code as u8)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn provider_classify(
        status: u32,
        quota: bool,
        auth: bool,
        context: bool,
        model: bool,
        rate: bool,
        server: bool,
    ) -> u8 {
        classify(
            status,
            Hints {
                quota,
                auth,
                context,
                model,
                rate,
                server,
            },
        ) as u8
    }

    // One instance per route. Negative values are refusals; the JS closure
    // sees only a numeric permit. Removing it also fences duplicate finishes.
    #[unsafe(no_mangle)]
    pub extern "C" fn provider_admit(now: f64) -> f64 {
        ROUTE.with_borrow_mut(|r| match r.circuit.admit(now) {
            Err(code) => -(code as u8 as f64),
            Ok(permit) => {
                r.next += 1;
                r.permits.insert(r.next, permit);
                r.next as f64
            }
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn provider_finish(id: f64, now: f64, code: i32, delay: f64) {
        use Failure::*;
        const FAILURES: [Failure; 10] = [
            InvalidRequest,
            Auth,
            Quota,
            UnknownModel,
            Context,
            Rate,
            UnclassifiedLimit,
            Timeout,
            Server,
            Transport,
        ];
        ROUTE.with_borrow_mut(|r| {
            let Some(permit) = r.permits.remove(&(id as u64)) else {
                return;
            };
            let outcome = match code {
                -1 => Outcome::Cancelled,
                0 => Outcome::Completed,
                1..=10 => Outcome::Failed(FAILURES[code as usize - 1]),
                _ => Outcome::Failed(InvalidRequest),
            };
            r.circuit
                .finish(permit, now, outcome, delay)
                .expect("local permit");
        });
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn provider_metric(index: u32) -> f64 {
        ROUTE.with_borrow(|r| {
            let s = r.circuit.snapshot();
            match index {
                0 => s.retry_at.unwrap_or(0.0),
                1 => s.last.map_or(0, |c| c as u8) as f64,
                2 => s.consecutive as f64,
                3 => s.in_flight as f64,
                4 => s.completed as f64,
                5 => s.failed as f64,
                6 => s.blocked as f64,
                _ => s.mean_ms.unwrap_or(-1.0),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wrong_route_cannot_consume_a_permit() {
        let mut primary = Circuit::default();
        let mut secondary = Circuit::default();
        let permit = primary.admit(0.0).unwrap();
        let permit = secondary
            .finish(permit, 1.0, Outcome::Completed, 0.0)
            .unwrap_err();
        assert_eq!(secondary.snapshot().in_flight, 0);
        assert_eq!(primary.snapshot().in_flight, 1);
        primary
            .finish(permit, 2.0, Outcome::Completed, 0.0)
            .unwrap();
        assert_eq!(primary.snapshot().completed, 1);
    }

    #[test]
    fn one_probe_and_stale_outcomes() {
        let mut c = Circuit::default();
        let older = c.admit(1.0).unwrap();
        let newer = c.admit(2.0).unwrap();
        c.finish(newer, 3.0, Outcome::Failed(Failure::Rate), 0.0)
            .unwrap();
        let probe = c.admit(2003.0).unwrap();
        assert_eq!(c.admit(2004.0).unwrap_err(), Failure::Rate);
        c.finish(older, 2005.0, Outcome::Failed(Failure::Quota), 900_000.0)
            .unwrap();
        c.finish(probe, 2006.0, Outcome::Completed, 0.0).unwrap();
        assert_eq!(c.snapshot().retry_at, Some(302005.0));
        assert_eq!(c.admit(3000.0).unwrap_err(), Failure::Quota);
        let retry = c.admit(302005.0).unwrap();
        c.finish(retry, 302005.0, Outcome::Cancelled, 0.0).unwrap();
        assert_eq!(c.snapshot().in_flight, 0);
        assert!(c.admit(302006.0).is_ok());
    }

    #[test]
    fn ambiguous_limits_are_not_transient() {
        assert_eq!(classify(429, Hints::default()), Failure::UnclassifiedLimit);
        assert_eq!(
            classify(
                429,
                Hints {
                    quota: true,
                    rate: true,
                    ..Hints::default()
                }
            ),
            Failure::Quota
        );
        assert_eq!(
            classify(
                403,
                Hints {
                    rate: true,
                    ..Hints::default()
                }
            ),
            Failure::Auth
        );
    }
}

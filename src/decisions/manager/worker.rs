//! Process lifecycle for a multiplexed transport. Session affinity and the
//! process slot are retained by HostPool until the caller observes OS exit.
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const CLEANUP_MS: u64 = 12_000;
const HANDSHAKE_MS: u64 = 500;

#[derive(Clone, Copy, Default, PartialEq, Eq, Deserialize, Serialize)]
enum Phase {
    #[default]
    Live,
    Retiring,
    Quarantined,
    Stopping,
    Terminating,
    Killed,
    Exited,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize)]
pub struct Worker {
    phase: Phase,
    native: bool,
}

#[derive(Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Event {
    Retire,
    Drain,
    Quarantine,
    Lost,
    FirstStart,
    Disconnect,
    Timeout,
    Exit,
}

#[derive(Default, Debug, Serialize)]
pub struct Effects {
    pub drain: bool,
    pub eof: bool,
    pub signal: Option<&'static str>,
    pub delay: Option<u64>,
    pub changed: bool,
}

impl Worker {
    pub fn retired(&self) -> bool {
        self.phase != Phase::Live
    }
    pub fn stopping(&self) -> bool {
        matches!(
            self.phase,
            Phase::Stopping | Phase::Terminating | Phase::Killed | Phase::Exited
        )
    }

    /// The adapter supplies facts and executes the returned I/O exactly once.
    /// A timer is only replaced when a new delay is present, or on exit.
    pub fn notify(&mut self, event: Event, channels: usize, execution_ms: u64) -> Effects {
        use Phase::*;
        let mut effects = Effects::default();
        let start = self.phase;
        match (self.phase, event) {
            (_, Event::Exit) => self.phase = Exited,
            (Live, Event::Retire | Event::Drain) => {
                effects.drain = event == Event::Drain && channels > 0;
                self.phase = Retiring;
            }
            (Live | Retiring, Event::Quarantine) => self.phase = Quarantined,
            (Live | Retiring | Quarantined, Event::FirstStart) => self.native = true,
            (Live | Retiring | Quarantined, Event::Lost)
            | (Quarantined | Stopping, Event::Timeout) => self.phase = Terminating,
            (Terminating, Event::Timeout) => self.phase = Killed,
            _ => (),
        }
        // An admitted peer keeps its complete turn budget after a faulty
        // sibling disconnects. Only that peer's first start can extend it.
        if channels == 0 {
            self.phase = match self.phase {
                Retiring => Stopping,
                Quarantined => Terminating,
                other => other,
            };
        }
        effects.changed = start == Live && self.retired() && self.phase != Exited;
        effects.eof = matches!(start, Live | Retiring | Quarantined)
            && matches!(self.phase, Stopping | Terminating);
        match self.phase {
            Quarantined if start != Quarantined || event == Event::FirstStart => {
                effects.delay = Some(execution_ms.saturating_add(CLEANUP_MS));
            }
            Stopping if start != Stopping => effects.delay = Some(CLEANUP_MS),
            Terminating if start != Terminating => {
                effects.signal = Some("SIGTERM");
                effects.delay = Some(if self.native {
                    CLEANUP_MS
                } else {
                    HANDSHAKE_MS
                });
            }
            Killed if start != Killed => effects.signal = Some("SIGKILL"),
            _ => (),
        }
        effects
    }
}

pub fn call(arg: Value) -> Result<Value> {
    let (state, event, channels, ms): (Option<Worker>, Event, usize, u64) =
        serde_json::from_value(arg)?;
    let mut worker = state.unwrap_or_default();
    let effects = worker.notify(event, channels, ms);
    Ok(
        json!({"worker":worker,"retired":worker.retired(),"stopping":worker.stopping(),"effects":effects}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn graceful_drain_quarantine_and_timeout_are_each_idempotent() {
        let mut worker = Worker::default();
        assert!(worker.notify(Event::Drain, 2, 1000).drain);
        assert!(!worker.notify(Event::Drain, 2, 1000).drain);
        assert!(worker.retired() && !worker.stopping());
        assert_eq!(
            worker.notify(Event::Quarantine, 2, 1000).delay,
            Some(13_000)
        );
        assert_eq!(worker.notify(Event::Quarantine, 2, 1000).delay, None);
        assert_eq!(
            worker.notify(Event::FirstStart, 1, 1000).delay,
            Some(13_000)
        );
        let stop = worker.notify(Event::Disconnect, 0, 1000);
        assert!(stop.eof);
        assert_eq!(stop.signal, Some("SIGTERM"));
        assert_eq!(stop.delay, Some(CLEANUP_MS));
        assert_eq!(worker.notify(Event::Lost, 0, 1000).signal, None);
        assert_eq!(
            worker.notify(Event::Timeout, 0, 1000).signal,
            Some("SIGKILL")
        );
        assert_eq!(worker.notify(Event::Timeout, 0, 1000).signal, None);
    }

    #[test]
    fn exit_ends_escalation_in_every_phase() {
        for event in [Event::Retire, Event::Lost, Event::Drain, Event::Quarantine] {
            let mut worker = Worker::default();
            worker.notify(event, 1, 1500);
            worker.notify(Event::Exit, 0, 1500);
            assert!(worker.stopping() && worker.retired());
            for callback in [Event::Timeout, Event::Lost, Event::Disconnect] {
                let action = worker.notify(callback, 0, 1500);
                assert!(!action.eof && action.signal.is_none() && action.delay.is_none());
            }
        }
        let mut worker = Worker::default();
        assert_eq!(
            worker.notify(Event::Lost, 1, 1500).delay,
            Some(HANDSHAKE_MS)
        );
    }
}

//! The host supplies opaque SHA-256 equality keys, monotonic time and process
//! receipts. Reuse the server's scheduler, including its detailed busy reasons.
//! A grant reserves capacity, but only a successful launch counts as a process.
use crate::policy::pool::{
    host::{Key, Request},
    state::{Action, Limits, State},
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::HashMap;

pub(super) struct Pool {
    scheduler: State<Request>,
    strategies: Value,
    width: usize,
    serial: u32,
    launched: u32,
    reused: u32,
    unconfirmed_exits: u32,
    workers: HashMap<u32, (String, String)>,
}

fn key(digest: &str) -> Result<Key> {
    ensure!(digest.len() == 64 && digest.is_ascii());
    let mut key = [0; 32];
    for (i, byte) in key.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&digest[i * 2..i * 2 + 2], 16)?;
    }
    Ok(key)
}

impl Pool {
    fn new(config: &Value) -> Result<Self> {
        let (workers, active, per_owner, pending, uses, idle_ms, wait_ms) =
            serde_json::from_value(config["init"].clone())?;
        let mut scheduler = State::new(Limits {
            workers,
            active,
            per_owner,
            pending,
            uses,
            idle_ms,
            wait_ms,
        });
        scheduler.set_max_idle(serde_json::from_value(config["idle"].clone())?);
        let rules = crate::decisions::node::pool::strategies();
        let mut strategies = json!({});
        for (engine, rule) in rules.as_object().unwrap() {
            strategies[engine] = rule["allowed"][rule["default"].as_str().unwrap()].clone();
        }
        Ok(Self {
            scheduler,
            strategies,
            width: serde_json::from_value(config["width"].clone())?,
            serial: 0,
            launched: 0,
            reused: 0,
            unconfirmed_exits: 0,
            workers: HashMap::new(),
        })
    }

    fn poll(&mut self, now: u64) -> Value {
        let state = &mut self.scheduler;
        let busy = |ticket, reason, wait| json!({"ticket":ticket,"reason":reason,"waitMs":wait});
        match state.poll(now) {
            Some(Action::Grant { job, slot }) => {
                let retiring = state.slots.iter().any(|s| s.id == slot && s.retiring);
                json!({"ticket":job.ticket,"slot":slot,"launch":slot == job.ticket,"retiring":retiring})
            }
            Some(Action::Retire(id)) => json!({"retire":id}),
            Some(Action::Overflow(job)) => busy(job.ticket, "overflow", state.last_wait_ms),
            Some(Action::Timeout(job)) => busy(job.ticket, "timeout", state.last_wait_ms),
            None => json!({"delay":state.next_deadline().map(|due| due.saturating_sub(now))}),
        }
    }

    fn stats(&self) -> Value {
        let state = self.scheduler.stats();
        let q = state.queue;
        let runtimes: Vec<_> = self
            .scheduler
            .slots
            .iter()
            .filter_map(|slot| {
                let (engine, mode) = self.workers.get(&slot.id)?;
                Some(json!({"engine":engine,"mode":mode,"active":slot.active,
                "uses":slot.uses,"retiring":slot.retiring}))
            })
            .collect();
        json!({
            "active":state.active,"pending":state.pending,"workers":state.workers,
            "idle":state.idle,"retiring":state.retiring,"draining":state.draining,
            "launched":self.launched,"reused":self.reused,"unconfirmedExits":self.unconfirmed_exits,
            "closed":state.draining,"runtimes":runtimes,
            "queue":{"waited":q.waited,"totalWaitMs":q.total_wait_ms,"maxWaitMs":q.max_wait_ms,
                "timeouts":q.timeouts,"overflows":q.overflows}
        })
    }

    fn admit(&mut self, preview: bool, arg: Value) -> Result<Value> {
        let (now, mode, owner, session, route): (u64, String, String, String, String) =
            serde_json::from_value(arg)?;
        if self.scheduler.stats().draining {
            return Ok(json!({"error":"RUNTIME_CLOSED"}));
        }
        if self.serial == i32::MAX as u32 {
            return Ok(json!({"error":"RUNTIME_TICKET_EXHAUSTED"}));
        }
        let ticket = self.serial + 1;
        let request = Request {
            ticket,
            owner: key(&owner)?,
            session: key(&session)?,
            route: key(&route)?,
            width: if mode == "shared" { self.width } else { 1 },
            ephemeral: mode == "ephemeral",
        };
        if preview {
            if !self.scheduler.can_replace(request, now) {
                return Ok(json!({"error":"RUNTIME_BUSY","reason":"overflow","waitMs":0}));
            }
        } else {
            self.serial = ticket;
            self.scheduler
                .submit(request, now.saturating_add(self.scheduler.limits.wait_ms));
        }
        Ok(ticket.into())
    }

    pub(super) fn dispatch(slot: &mut Option<Self>, op: &str, arg: Value) -> Result<Value> {
        if op == "init" && slot.is_none() {
            let mut pool = Self::new(&arg[0])?;
            let rules = crate::decisions::node::pool::strategies();
            for pair in arg[1].as_array().context("expected mode overrides")? {
                let engine = pair[0].as_str().unwrap_or_default();
                let mode = pair[1].as_str().unwrap_or_default();
                let strategy = &rules[engine]["allowed"][mode];
                if strategy.is_null() {
                    return Ok(json!({"type":"Unsupported engine runtime mode"}));
                }
                pool.strategies[engine] = strategy.clone();
            }
            *slot = Some(pool);
            return Ok(Value::Null);
        }
        let pool = slot.as_mut().context("pool not initialized")?;
        let state = &mut pool.scheduler;
        match op {
            "route" => {
                let (engine, dynamic, steering): (String, bool, bool) =
                    serde_json::from_value(arg)?;
                let variant = if dynamic {
                    "dynamic"
                } else if steering {
                    "steering"
                } else {
                    "normal"
                };
                let mode = pool.strategies[engine][variant]
                    .as_str()
                    .unwrap_or("ephemeral");
                return Ok(json!({"mode":mode,"capacity":if mode=="shared" {pool.width} else {1}}));
            }
            "preflight" | "submit" => return pool.admit(op == "preflight", arg),
            "poll" => return Ok(pool.poll(serde_json::from_value(arg)?)),
            "launched" => {
                let (id, engine, mode) = serde_json::from_value(arg)?;
                pool.workers.insert(id, (engine, mode));
                pool.launched += 1;
            }
            "reused" => pool.reused += 1,
            "retire" => {
                let id: u32 = serde_json::from_value(arg)?;
                if let Some(slot) = state.slots.iter_mut().find(|s| s.id == id) {
                    slot.retiring = true;
                }
            }
            "exit" => {
                let (id, confirmed): (u32, bool) = serde_json::from_value(arg)?;
                if pool.workers.remove(&id).is_some() && !confirmed {
                    pool.unconfirmed_exits += 1;
                }
                state.exited(id);
            }
            "cancel" | "release" => {
                let (ticket, now) = serde_json::from_value(arg)?;
                if op == "cancel" {
                    state.retain(Some(now), |job| job.ticket != ticket);
                } else {
                    state.release(ticket, now);
                }
            }
            "drain" => state.drain(serde_json::from_value(arg)?).for_each(drop),
            "stats" => return Ok(pool.stats()),
            _ => bail!("invalid pool operation"),
        }
        Ok(Value::Null)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::decisions::manager::Manager;

    fn request(now: u64, session: &str) -> Value {
        json!([
            now,
            "shared",
            "00".repeat(32),
            session.repeat(32),
            "ff".repeat(32)
        ])
    }

    #[test]
    fn admission_counters_distinguish_busy_wait_and_physical_exit() -> Result<()> {
        let mut m = Manager::default();
        let cfg = json!({"init":[1,2,2,1,20,1000,10],"idle":1,"width":2});
        m.call("pool.init", json!([cfg, []]))?;
        assert_eq!(m.call("pool.submit", request(1, "01"))?, 1);
        assert_eq!(m.call("pool.poll", json!(1))?["launch"], true);
        m.call("pool.launched", json!([1, "dsh", "shared"]))?;
        let before = m.call("pool.stats", Value::Null)?;
        assert_eq!(m.call("pool.preflight", request(2, "01"))?, 2);
        assert_eq!(m.call("pool.stats", Value::Null)?, before);
        assert_eq!(m.call("pool.submit", request(2, "01"))?, 2);
        assert_eq!(m.call("pool.poll", json!(2))?["delay"], 10);
        m.call("pool.submit", request(3, "01"))?;
        assert_eq!(m.call("pool.poll", json!(3))?["reason"], "overflow");
        m.call("pool.submit", request(4, "02"))?;
        let next = m.call("pool.poll", json!(4))?;
        assert_eq!(next["slot"], 1);
        assert_eq!(next["launch"], false);
        m.call("pool.reused", Value::Null)?;
        assert_eq!(
            m.call("pool.poll", json!(13))?,
            json!({"ticket":2,"reason":"timeout","waitMs":11})
        );
        m.call("pool.drain", json!(14))?;
        let stats = m.call("pool.stats", Value::Null)?;
        assert_eq!(
            stats["runtimes"][0],
            json!({"engine":"dsh","mode":"shared","active":2,"uses":2,"retiring":true})
        );
        assert_eq!(stats["reused"], 1);
        assert_eq!(stats["queue"]["overflows"], 1);
        assert_eq!(stats["queue"]["timeouts"], 1);
        assert_eq!(
            m.call("pool.submit", request(15, "02"))?["error"],
            "RUNTIME_CLOSED"
        );
        m.call("pool.exit", json!([1, false]))?;
        m.call("pool.exit", json!([1, false]))?;
        m.call("pool.release", json!([1, 17]))?;
        m.call("pool.release", json!([4, 17]))?;
        let stats = m.call("pool.stats", Value::Null)?;
        assert_eq!(stats["unconfirmedExits"], 1);
        assert_eq!(stats["active"], 0);
        assert_eq!(stats["workers"], 0);
        Ok(())
    }

    #[test]
    fn unsupported_sharing_and_steering_fail_closed() -> Result<()> {
        let mut m = Manager::default();
        let cfg = crate::decisions::node::pool::configuration(false, json!({"maxPerRuntime":3}));
        assert!(m.call("pool.init", json!([cfg, [["claude", "shared"]]]))?["type"].is_string());
        m.call("pool.init", json!([cfg, []]))?;
        assert_eq!(
            m.call("pool.route", json!(["dsh", false, false]))?,
            json!({"mode":"shared","capacity":3})
        );
        for args in [
            json!(["dsh", false, true]),
            json!(["codex", true, false]),
            json!(["unknown", false, false]),
        ] {
            assert_eq!(
                m.call("pool.route", args)?,
                json!({"mode":"ephemeral","capacity":1})
            );
        }
        assert!(m.call("pool.submit", request(1, "X")).is_err());
        assert_eq!(m.call("pool.submit", request(1, "01"))?, 1);
        Ok(())
    }
}

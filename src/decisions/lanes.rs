//! In-process admission for one route multiplexer. The host compares private
//! principals and route keys. Rust owns the generation, quotas and leases.
//! An execution can be reused after rotation, but a retired lease cannot be
//! used to release its replacement.
use anyhow::{Result, bail, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub struct Lease {
    pub id: String,
    pub session: String,
    pub execution: String,
}

#[derive(Default)]
pub struct Lanes {
    limit: usize,
    per_session: usize,
    generation: u64,
    closed: bool,
    sessions: HashMap<String, usize>,
    executions: HashSet<String>,
    active: HashMap<String, Active>,
    // Keep insertion order for public snapshots and synchronous cancellation.
    order: Vec<String>,
    binding: Option<(String, String)>,
}

struct Active {
    lease: Lease,
    operations: usize,
}

type Admission<T> = std::result::Result<T, &'static str>;

/// Adapter-facing operation names, aliases and terminal-state diagnostics.
/// Arguments and callback values are always resolved by the local host.
pub fn contract() -> Value {
    json!({
        "context":{"kind":"agent-kernel.runtime-route-context","version":1},
        "operations":[
            ["model",["request","modelRequest"],"RUNTIME_MODEL_UNAVAILABLE"],
            ["tool",["invokeTool","toolCallback"],"RUNTIME_TOOL_UNAVAILABLE"]
        ],
        "states":{
            "stale":["RUNTIME_PROFILE_STALE","Runtime profile is stale for "],
            "cancelled":["RUNTIME_CANCELLED","Lane was cancelled before "],
            "closed":["RUNTIME_ROUTE_CLOSED","Lane is closed before "]
        },
        "closed":["RUNTIME_CLOSED","Route multiplexer is closed"],
        "rotation":["RUNTIME_PROFILE_STALE","Runtime profile revision changed"],
        "missing":["RUNTIME_LANE_NOT_FOUND","Unknown route lane"]
    })
}

impl Lanes {
    pub fn new(limit: usize, per_session: usize) -> Result<Self> {
        ensure!((1..=4096).contains(&limit) && (1..=limit).contains(&per_session));
        Ok(Self {
            limit,
            per_session,
            ..Self::default()
        })
    }

    pub fn open(
        &mut self,
        generation: u64,
        route_matches: bool,
        session_matches: bool,
        lease: Lease,
    ) -> Admission<()> {
        if self.closed {
            return Err("RUNTIME_CLOSED");
        }
        if generation != self.generation || !route_matches {
            return Err("RUNTIME_PROFILE_STALE");
        }
        if !session_matches {
            return Err("RUNTIME_SCOPE_MISMATCH");
        }
        if self.active.len() >= self.limit {
            return Err("RUNTIME_BUSY");
        }
        if self.sessions.get(&lease.session).copied().unwrap_or(0) >= self.per_session {
            return Err("RUNTIME_SESSION_BUSY");
        }
        if self.active.contains_key(&lease.id) || !self.executions.insert(lease.execution.clone()) {
            return Err("RUNTIME_EXECUTION_EXISTS");
        }
        *self.sessions.entry(lease.session.clone()).or_default() += 1;
        self.order.push(lease.id.clone());
        self.active.insert(
            lease.id.clone(),
            Active {
                lease,
                operations: 0,
            },
        );
        Ok(())
    }

    pub fn release(&mut self, id: &str, generation: u64) -> bool {
        if self.generation != generation {
            return false;
        }
        let Some(Active { lease, .. }) = self.active.remove(id) else {
            return false;
        };
        self.order.retain(|lane| lane != id);
        self.executions.remove(&lease.execution);
        if let Some(count) = self.sessions.get_mut(&lease.session) {
            *count -= 1;
            if *count == 0 {
                self.sessions.remove(&lease.session);
            }
        }
        true
    }

    fn retire(&mut self) {
        self.generation += 1;
        self.sessions.clear();
        self.executions.clear();
        self.active.clear();
        self.order.clear();
    }

    pub fn rotate(&mut self, same_principal: bool, same_route: bool) -> Admission<u64> {
        if self.closed {
            return Err("RUNTIME_CLOSED");
        }
        if !same_principal {
            return Err("RUNTIME_OWNER_MISMATCH");
        }
        if !same_route {
            self.retire()
        }
        Ok(self.generation)
    }

    pub fn close(&mut self) {
        if !self.closed {
            self.closed = true;
            self.retire();
        }
    }

    pub fn call(&mut self, op: &str, arg: Value) -> Result<Value> {
        let result = match op {
            "init" if self.limit == 0 => {
                let Some(limit) = arg[0].as_u64().filter(|n| (1..=4096).contains(n)) else {
                    return Ok(json!({"range":"Invalid runtime route maxLanes"}));
                };
                let Some(per) = arg[1].as_u64().filter(|n| (1..=limit).contains(n)) else {
                    return Ok(json!({"range":"Invalid runtime route maxPerSession"}));
                };
                *self = Self::new(limit as usize, per as usize)?;
                Ok(0)
            }
            "bind" if self.binding.is_none() && self.active.is_empty() => {
                self.binding = Some(serde_json::from_value(arg)?);
                Ok(self.generation)
            }
            "replace" => {
                let binding = serde_json::from_value::<(String, String)>(arg)?;
                let Some((owner, route)) = &self.binding else {
                    bail!("missing route binding")
                };
                let changed = *route != binding.1;
                let ids = changed.then(|| self.order.clone());
                match self.rotate(*owner == binding.0, !changed) {
                    Ok(generation) => {
                        self.binding = Some(binding);
                        return Ok(json!({"generation":generation,"detach":ids}));
                    }
                    Err(code) => Err(code),
                }
            }
            "reserve" => {
                let (generation, route, session, lease): (u64, String, bool, Lease) =
                    serde_json::from_value(arg)?;
                let matches = self.binding.as_ref().is_some_and(|(_, r)| *r == route);
                self.open(generation, matches, session, lease)
                    .map(|_| self.generation)
            }
            "begin" | "end" => {
                let (id, generation): (String, u64) = serde_json::from_value(arg)?;
                if let Some(lane) = self.active.get_mut(&id)
                    && generation == self.generation
                {
                    if op == "begin" {
                        lane.operations += 1;
                    } else {
                        lane.operations = lane.operations.saturating_sub(1);
                    }
                    return Ok(Value::Null);
                }
                if op == "end" {
                    // A late completion after rotation cannot charge a new lease.
                    return Ok(Value::Null);
                }
                Err("RUNTIME_PROFILE_STALE")
            }
            "stats" => {
                let lanes = self.order.iter().map(|id| {
                    json!({"id":id,"state":"open","operations":self.active[id].operations})
                }).collect::<Vec<_>>();
                return Ok(json!({"closed":self.closed,"active":lanes.len(),"lanes":lanes}));
            }
            "open" => {
                let (generation, route, session, lease) = serde_json::from_value(arg)?;
                self.open(generation, route, session, lease)
                    .map(|_| self.generation)
            }
            "release" => {
                let (id, generation): (String, u64) = serde_json::from_value(arg)?;
                return Ok(self.release(&id, generation).into());
            }
            "rotate" => {
                let (principal, route) = serde_json::from_value(arg)?;
                self.rotate(principal, route)
            }
            "close" => {
                self.close();
                Ok(self.generation)
            }
            _ => bail!("invalid route operation"),
        };
        Ok(match result {
            Ok(generation) => json!({"generation":generation}),
            Err(code) => {
                let message = match code {
                    "RUNTIME_CLOSED" => "Route multiplexer is closed",
                    "RUNTIME_PROFILE_STALE" => {
                        "Lane profile does not match the active route revision"
                    }
                    "RUNTIME_OWNER_MISMATCH" => "Route revision cannot change owner or actor",
                    "RUNTIME_SCOPE_MISMATCH" => "Lane session does not match its profile",
                    "RUNTIME_BUSY" => "Route multiplexer lane limit reached",
                    "RUNTIME_SESSION_BUSY" => "A lane already owns this session",
                    "RUNTIME_EXECUTION_EXISTS" => "Execution lease already exists",
                    _ => code,
                };
                json!({"error":code,"message":message})
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn lease(id: &str, session: &str, execution: &str) -> Lease {
        Lease {
            id: id.into(),
            session: session.into(),
            execution: execution.into(),
        }
    }

    #[test]
    fn generation_fences_late_release_even_when_every_id_is_reused() {
        let mut state = Lanes::new(2, 1).unwrap();
        let open = |s: &mut Lanes, g| s.open(g, true, true, lease("a", "s", "e"));
        open(&mut state, 0).unwrap();
        assert_eq!(state.rotate(false, false), Err("RUNTIME_OWNER_MISMATCH"));
        assert_eq!(state.rotate(true, true), Ok(0));
        assert_eq!(open(&mut state, 0), Err("RUNTIME_SESSION_BUSY"));
        assert_eq!(state.rotate(true, false), Ok(1));
        assert_eq!(open(&mut state, 0), Err("RUNTIME_PROFILE_STALE"));
        open(&mut state, 1).unwrap();
        assert!(!state.release("a", 0));
        assert_eq!(
            state.open(1, true, true, lease("b", "other", "e")),
            Err("RUNTIME_EXECUTION_EXISTS")
        );
        assert!(state.release("a", 1));
        assert!(state.sessions.is_empty());
        state.close();
        assert_eq!(open(&mut state, 1), Err("RUNTIME_CLOSED"));
    }

    #[test]
    fn new_routes_preserve_order_and_ignore_completions_for_old_operations() -> Result<()> {
        let mut s = Lanes::new(3, 2)?;
        s.call("bind", json!(["owner", "v1"]))?;
        let open =
            |id: &str, g: u64, r: &str| json!([g,r,true,{"id":id,"session":id,"execution":id}]);
        for id in ["b", "a"] {
            s.call("reserve", open(id, 0, "v1"))?;
        }
        s.call("begin", json!(["b", 0]))?;
        assert_eq!(s.call("stats", Value::Null)?["lanes"][0]["operations"], 1);
        assert_eq!(
            s.call("replace", json!(["foreign", "v2"]))?["error"],
            "RUNTIME_OWNER_MISMATCH"
        );
        assert!(s.call("replace", json!(["owner", "v1"]))?["detach"].is_null());
        assert_eq!(
            s.call("replace", json!(["owner", "v2"]))?["detach"],
            json!(["b", "a"])
        );
        assert_eq!(
            s.call("reserve", open("b", 1, "v1"))?["error"],
            "RUNTIME_PROFILE_STALE"
        );
        s.call("reserve", open("b", 1, "v2"))?;
        s.call("begin", json!(["b", 1]))?;
        s.call("end", json!(["b", 0]))?;
        assert_eq!(s.call("stats", Value::Null)?["lanes"][0]["operations"], 1);
        Ok(())
    }
}

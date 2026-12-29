//! The worker, server CLI and host pool share the limits and mode resolver.
//! The host supplies numeric options only and binds private paths locally.
use crate::{
    decisions::assembly::DRIVERS,
    policy::pool::route::{self, Mode},
};
use serde_json::{Value, json};

#[cfg(not(target_arch = "wasm32"))]
use crate::server as limits;
#[cfg(target_arch = "wasm32")]
#[path = "../../server/limits.rs"]
pub mod limits;

pub fn configuration(server: bool, options: Value) -> Value {
    let mut cfg = limits::Limits::default();
    let rules = limits::limit_manifest();
    let invalid = json!({"error":"Invalid runtime pool limit"});
    let mut flags = vec![];
    for (key, value) in options.as_object().into_iter().flatten() {
        if key == "maxPerOwner" && !server {
            continue;
        }
        let Some(flag) = rules[key]["flag"].as_str() else {
            return invalid;
        };
        let raw = value.to_string();
        if cfg.set_numeric(flag, &raw).is_err()
            || !value.as_u64().is_some_and(|n| {
                n >= rules[key]["min"].as_u64().unwrap() && n <= rules[key]["max"].as_u64().unwrap()
            })
        {
            return if server {
                json!({"error":format!("Invalid server limit {key}")})
            } else {
                invalid
            };
        }
        if server {
            flags.extend([flag.to_owned(), raw]);
        }
    }
    if cfg.validate().is_err() {
        return json!({"error":"maxIdleWorkers cannot exceed maxWorkers"});
    }
    if server {
        return json!({"flags":flags, "channels":cfg.max_active+cfg.max_pending});
    }
    let owner = match options.get("maxPerOwner") {
        Some(value) => match value
            .as_u64()
            .filter(|v| (1..=cfg.max_active as u64).contains(v))
        {
            Some(value) => value as usize,
            None => return invalid,
        },
        None => cfg.max_active,
    };
    json!({"init":[cfg.max_workers,cfg.max_active,owner,cfg.max_pending,cfg.max_uses,cfg.idle_ms,cfg.wait_ms],
        "idle":cfg.max_idle_workers.unwrap_or(cfg.max_workers), "width":cfg.max_per_runtime})
}

/// Precompute the allowed overrides and the two dynamic fallbacks once.
/// Unknown drivers can run only in an isolated process.
pub fn strategies() -> Value {
    let modes = [
        ("ephemeral", Mode::Ephemeral),
        ("session", Mode::Session),
        ("shared", Mode::Shared),
    ];
    let mut table = json!({});
    for driver in DRIVERS {
        let Some((_, supported)) = modes
            .iter()
            .find(|(key, _)| *key == driver.session_strategy)
        else {
            continue;
        };
        if *supported == Mode::Ephemeral {
            continue;
        }
        let dsh = driver.backend == "dsh";
        let mut allowed = json!({});
        for (name, requested) in modes {
            let resolve = |dynamic, steering| {
                route::resolve(*supported, requested, dynamic, dsh, steering)
                    .map(|mode| modes[mode as usize].0)
            };
            if let Some(normal) = resolve(false, false) {
                allowed[name] = json!({"normal":normal,"dynamic":resolve(true,false),"steering":resolve(false,true)});
            }
        }
        table[driver.backend] = json!({"default":driver.session_strategy,"allowed":allowed});
    }
    table
}

//! No WASI or JS imports. One instance per turn, including its private tool history.
#[path = "../../src/gateway/mod.rs"]
pub mod gateway;
#[path = "../../src/policy/provider.rs"]
pub mod provider;
pub mod policy {
    pub use crate::provider;
}

use anyhow::{Context, Result, bail, ensure};
use gateway::{Auth, Gateway, Protocol, Route};
use serde_json::{Value, json};
use std::cell::RefCell;

thread_local! {
    static IDS:RefCell<(String,u64)>=RefCell::default();
    static INSTANCE:RefCell<Instance>=RefCell::default();
}
pub(crate) fn opaque_id() -> String {
    IDS.with_borrow_mut(|(prefix, count)| {
        *count += 1;
        format!("{prefix}-{count:x}")
    })
}

#[derive(Default)]
struct Instance {
    input: Vec<u8>,
    output: Vec<u8>,
    gateway: Option<Gateway>,
}

fn utility(arg: Value) -> Result<Value> {
    let mode = arg["mode"].as_str();
    Ok(match arg["op"].as_str() {
        Some("thinking") => gateway::messages::thinking(
            mode,
            arg["effort"].as_str(),
            arg["limit"].as_u64().context("limit")?,
        )?,
        Some("transport") => {
            let protocol: Protocol = serde_json::from_value(arg["protocol"].clone())?;
            let auth: Option<Auth> = serde_json::from_value(arg["auth"].clone())?;
            protocol.transport(arg["origin"].as_str().context("origin")?, auth)?
        }
        Some("capabilities") => json!({
            "levels":gateway::effort::LEVELS,
            "adaptive":gateway::effort::supported(Some("adaptive")),
            "budget":gateway::effort::supported(Some("budget"))
        }),
        Some("workerMessages") => Value::Array(gateway::messages::worker_messages(
            arg["messages"].as_array().context("messages")?,
        )?),
        Some("catalog") => gateway::effort::catalog(arg["data"].as_array().context("models")?),
        Some("tokens") => gateway::responses::tokens(&arg["response"]).unwrap_or(Value::Null),
        Some("allowed") => {
            gateway::responses::allowed(&arg["event"], arg["tools"].as_array().context("tools")?)
                .into()
        }
        Some("failure") => gateway::failure::classify_error(
            arg["status"].as_u64().filter(|s| *s <= 599).unwrap_or(600) as u32,
            &arg["body"],
        )
        .into(),
        _ => bail!("unknown operation"),
    })
}
impl Instance {
    fn run(&mut self, op: u32) -> Result<Vec<u8>> {
        if op == 0 {
            let mut args: Value = serde_json::from_slice(&self.input)?;
            let seed = args["seed"].as_str().context("session seed")?.to_owned();
            ensure!(
                seed.len() == 36 && seed.bytes().all(|x| x.is_ascii_hexdigit() || x == b'-'),
                "invalid seed"
            );
            IDS.set((seed, 0));
            self.gateway = Some(if let Some(names) = args.get("names") {
                Gateway::decode_messages(serde_json::from_value(names.clone())?)
            } else {
                let route: Route = serde_json::from_value(args["route"].take())?;
                Gateway::new(route)?
            });
            return Ok(b"true".to_vec());
        }
        if op == 4 {
            return Ok(serde_json::to_vec(&utility(serde_json::from_slice(
                &self.input,
            )?)?)?);
        }
        let gateway = self.gateway.as_mut().context("missing route")?;
        Ok(match op {
            1 => {
                let mut v: Value = serde_json::from_slice(&self.input)?;
                let tools = serde_json::from_value(v["tools"].take())?;
                let body = v["body"].take();
                let result = gateway.prepare(
                    body,
                    tools,
                    v["instructions"].as_str().unwrap_or_default(),
                    v["buffered"] == true,
                )?;
                serde_json::to_vec(&result)?
            }
            2 => serde_json::to_vec(&gateway.feed(&self.input)?)?,
            3 => serde_json::to_vec(&gateway.finish()?)?,
            5 => {
                gateway.cancel();
                b"true".to_vec()
            }
            _ => bail!("unknown operation"),
        })
    }
}

// The caller copies only into the allocated slice. There are no arbitrary
// pointer arguments or references across calls. A zero result denotes failure.
#[cfg_attr(feature = "gateway", unsafe(no_mangle))]
pub extern "C" fn input(len: usize) -> *mut u8 {
    INSTANCE.with_borrow_mut(|s| {
        if len > 16 * 1024 * 1024 {
            return std::ptr::null_mut();
        }
        s.input.resize(len, 0);
        s.input.as_mut_ptr()
    })
}
#[cfg_attr(feature = "gateway", unsafe(no_mangle))]
pub extern "C" fn run(op: u32) -> *const u8 {
    INSTANCE.with_borrow_mut(|s| {
        s.output.clear();
        let result = s.run(op);
        s.input.clear();
        match result {
            Err(_) => std::ptr::null(),
            Ok(bytes) => {
                s.output = bytes;
                s.output.as_ptr()
            }
        }
    })
}
#[cfg_attr(feature = "gateway", unsafe(no_mangle))]
pub extern "C" fn length() -> usize {
    INSTANCE.with_borrow(|s| s.output.len())
}
#[cfg_attr(feature = "gateway", unsafe(no_mangle))]
pub extern "C" fn interval(units: u32) -> u32 {
    gateway::snapshot_interval_ms(units)
}

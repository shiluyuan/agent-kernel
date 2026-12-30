//! Portable policy for local clients. Process handles, service credentials,
//! host databases, callbacks and private document references remain local.
use anyhow::{Result, bail};
use serde_json::{Value, json};

pub mod client;
pub mod context;
pub mod evidence;
mod history;
pub mod inventory;
pub mod local;
mod managed;
pub mod pool;
pub mod workflow;

fn validation(check: Result<()>) -> Value {
    match check {
        Ok(()) => Value::Null,
        Err(error) => json!({"error":error.to_string()}),
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        name if name.starts_with("mcp") => local::validate(op, arg)?,
        "managedWatch" => managed::watch(arg),
        "managedCallback" => managed::callback(&arg),
        "continuation" => client::continuation(arg),
        "pool" | "server" => pool::configuration(op == "server", arg),
        "workflow" => workflow::validate(arg),
        "inventory" => inventory::check(arg)?,
        "wire" => client::wire(),
        "timeouts" => client::timeouts(&arg).map_or(Value::Null, |range| json!({"range":range})),
        "gate" => {
            let (valid, texts, distinct, id) = serde_json::from_value(arg)?;
            validation(evidence::gate(valid, texts, distinct, id))
        }
        "evidence" => validation(serde_json::from_value::<evidence::Evidence>(arg)?.check()),
        "assess" => evidence::assess(serde_json::from_value(arg)?),
        "contextInput" => history::input(&arg),
        "contextStore" => history::store(&arg),
        "contextSql" => context::statements(),
        "window" => match serde_json::from_value::<context::Window>(arg)?.select() {
            Ok(window) => window,
            Err("Invalid summarizer") => json!({"error":"Invalid summarizer"}),
            Err(message) => json!({"range":message}),
        },
        _ => bail!("invalid client decision"),
    })
}

#[cfg(test)]
mod tests;

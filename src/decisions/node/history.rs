//! Snapshot, paging and write plans. Keys, stamps, plaintext, hashes and SQLite
//! handles stay in the caller. Its transaction spans the read and write plan.
use crate::policy::context::{
    HISTORY_BYTES, HISTORY_MESSAGES, context_summary_bytes, context_tail,
};
use serde_json::{Value, json};

const MAX_REVISION: u64 = (1 << 53) - 1;
const MAX_TURNS: u64 = u32::MAX as u64;
const CONFLICT: &str = "Context revision conflict";

pub fn input(arg: &Value) -> Value {
    if arg["inScope"] != true {
        return json!({"error":"Execution outside context scope"});
    }
    if arg["fresh"] != true {
        return json!({"error":"Context requires a fresh execution without supplied history or contextPlan"});
    }
    let Some(bytes) = arg["bytes"]
        .as_u64()
        .filter(|n| (2..=HISTORY_BYTES as u64).contains(n))
    else {
        return json!({"range":"Invalid maxBytes"});
    };
    let Some(messages) = arg["messages"]
        .as_u64()
        .filter(|n| *n <= HISTORY_MESSAGES as u64)
    else {
        return json!({"range":"Invalid maxMessages"});
    };
    if arg["memories"].as_u64().is_none_or(|n| n > messages) {
        return json!({"error":"Invalid memory selection"});
    }
    json!({"tail":context_tail(messages as usize),"summaryBytes":context_summary_bytes(bytes as usize)})
}

fn integer(arg: &Value, field: &str, min: u64, max: u64, label: &str) -> Result<u64, Value> {
    arg[field]
        .as_u64()
        .filter(|n| (min..=max).contains(n))
        .ok_or_else(|| json!({"range":format!("Invalid {label}")}))
}

fn plan(arg: &Value) -> Result<Value, Value> {
    let count = match arg["mode"].as_str() {
        Some("page") => integer(arg, "count", 1, 256, "page limit")?,
        Some("prepare") => {
            context_tail(integer(arg, "count", 0, HISTORY_MESSAGES as u64, "maxMessages")? as usize)
                as u64
        }
        _ => MAX_TURNS,
    };
    let revision = if arg.get("revision").is_some() {
        integer(arg, "revision", 1, MAX_REVISION, "context revision")?
    } else {
        0
    };
    if arg.get("expected").is_some()
        && integer(arg, "expected", 0, MAX_REVISION, "expectedRevision")? != revision
    {
        return Err(json!({"error":CONFLICT}));
    }
    let total = integer(arg, "total", 0, MAX_TURNS, "turn count")?;
    let end = if revision != 0 && arg.get("before").is_some() {
        integer(arg, "before", 0, total, "before")?
    } else {
        total
    };
    let mut result =
        json!({"revision":revision,"total":total,"start":end.saturating_sub(count),"end":end});
    let start = match arg["mode"].as_str() {
        Some("append") => total,
        Some("save") => {
            if revision != 0 && arg["matches"] == false {
                return Err(json!({"error":CONFLICT}));
            }
            let same = arg["matches"] == true && arg["stamped"] == true;
            result["reset"] = (arg["stamped"] == true && !same).into();
            if same { total } else { 0 }
        }
        _ => return Ok(result),
    };
    let updated = if arg["mode"] == "append" {
        total + 1
    } else {
        integer(arg, "size", start, MAX_TURNS, "turn count")?
    };
    // Idempotent append may still return its old revision at either limit.
    result["write"] = if updated > MAX_TURNS {
        json!({"range":"Invalid turn count"})
    } else if revision == MAX_REVISION {
        json!({"range":"Invalid context revision"})
    } else {
        json!({"revision":revision+1,"total":updated,"start": if arg["legacy"] == true {0}else{start}})
    };
    Ok(result)
}

pub fn store(arg: &Value) -> Value {
    plan(arg).unwrap_or_else(|err| err)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn appends_are_bounded_and_legacy_import_replays_the_full_prefix() {
        let mut req = json!({"mode":"append","revision":8,"expected":8,"total":99});
        assert_eq!(
            store(&req)["write"],
            json!({"revision":9,"total":100,"start":99})
        );
        req["legacy"] = true.into();
        assert_eq!(store(&req)["write"]["start"], 0);
        req["total"] = MAX_TURNS.into();
        assert_eq!(store(&req)["write"]["range"], "Invalid turn count");
        req["expected"] = 7.into();
        assert_eq!(store(&req)["error"], CONFLICT);
    }
    #[test]
    fn an_equal_revision_after_rollback_is_not_the_same_snapshot() {
        let mut req =
            json!({"mode":"save","revision":3,"expected":3,"total":9,"size":10,"stamped":true});
        assert_eq!(store(&req)["reset"], true);
        req["matches"] = true.into();
        assert_eq!(store(&req)["write"]["start"], 9);
        assert_eq!(store(&req)["reset"], false);
        req["matches"] = false.into();
        assert_eq!(store(&req)["error"], CONFLICT);
    }
    #[test]
    fn preparation_limits_do_not_wrap_to_wasm_word_size() {
        let mut req = json!({"mode":"prepare","revision":2,"total":8,"count":5});
        assert_eq!(store(&req)["start"], 6);
        req["count"] = (1u64 << 32).into();
        assert_eq!(store(&req)["range"], "Invalid maxMessages");
        let mut scope = json!({"inScope":true,"fresh":true,"bytes":128,"messages":4,"memories":4});
        assert_eq!(input(&scope)["tail"], 2);
        scope["bytes"] = ((1u64 << 32) + 128).into();
        assert_eq!(input(&scope)["range"], "Invalid maxBytes");
    }
}

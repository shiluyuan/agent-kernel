//! Pure host recovery decisions. The host owns clocks, atomic reservations,
//! authorization, retries of read-only callbacks and the durable commit.
//! Never accept a receipt body, key, tool arguments or provider diagnostics.
use crate::policy::tool::{receipt_lease, receipt_retry};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

const MAX_SAFE: u64 = (1u64 << 53) - 1;

fn clock(v: &Value) -> Result<f64> {
    v.as_f64().context("missing recovery clock")
}

// JS parses HTTP dates using the host's supported date syntax. A digit-only
// Retry-After is always seconds relative to the original failure timestamp.
fn retry_at(arg: &Value, now: f64) -> f64 {
    let at = arg["seconds"]
        .as_f64()
        .map(|seconds| now + seconds * 1000.0)
        .or_else(|| arg["date"].as_f64())
        .unwrap_or_default();
    if at.is_finite() && at > now { at } else { 0.0 }
}

// Model steps are operator-driven, unlike automatic provider failover. A
// 429 may be retried after cooldown but does not authorize a standby route.
fn failure(arg: &Value) -> Result<Value> {
    let now = clock(&arg["now"])?;
    let status = arg["status"].as_u64().filter(|n| (400..=599).contains(n));
    let kind = match status {
        Some(429) => "limited",
        Some(500 | 502 | 503 | 504) => "unavailable",
        None | Some(408) => "uncertain",
        _ => "blocked",
    };
    let attempt = arg["attempt"].as_u64().unwrap_or(1);
    let backoff = (1000u64 << attempt.saturating_sub(1).min(6)).min(60_000);
    let until = (kind != "blocked").then(|| (now + backoff as f64).max(retry_at(arg, now)));
    Ok(json!({"kind":kind,"status":status,"retryAt":until}))
}

fn valid_options(arg: &Value) -> bool {
    arg["leaseMs"]
        .as_u64()
        .is_some_and(|n| (1..=MAX_SAFE).contains(&n))
        && arg["maxAttempts"]
            .as_u64()
            .is_some_and(|n| (1..=100).contains(&n))
}

fn model(arg: &Value) -> Result<Value> {
    ensure!(valid_options(arg), "invalid step policy");
    let now = clock(&arg["now"])?;
    let state = &arg["state"];
    let (mut kind, attempt, until) = if state.is_null() {
        ("ready", 0, None)
    } else {
        let kind = state["kind"].as_str().context("invalid model state")?;
        let attempt = state["attempt"].as_u64().context("invalid attempt")?;
        ensure!(
            matches!(
                kind,
                "running" | "succeeded" | "limited" | "unavailable" | "uncertain" | "blocked"
            ) && (1..=100).contains(&attempt),
            "invalid model state"
        );
        (kind, attempt, state["retryAt"].as_f64())
    };
    if kind == "running" && until.is_some_and(|deadline| now >= deadline) {
        kind = "uncertain";
    }
    let retryable = attempt < arg["maxAttempts"].as_u64().unwrap_or_default()
        && matches!(kind, "limited" | "unavailable" | "uncertain");
    let current = arg["current"] == true;
    let run = current
        && (kind == "ready" || (retryable && until.is_some_and(|deadline| now >= deadline)))
        && (kind != "uncertain" || arg["confirmed"] == true);
    let reconcile = current && matches!(kind, "running" | "unavailable" | "uncertain");
    let ticket = run.then(|| {
        json!({"kind":"running","attempt":attempt+1,"status":null,
        "retryAt":now+arg["leaseMs"].as_f64().unwrap_or_default()})
    });
    Ok(
        json!({"state":{"kind":kind,"attempt":attempt,"retryable":retryable,"status":state["status"].as_u64(),"retryAt":until},
        "ticket":ticket,"reconcile":reconcile}),
    )
}

fn receipt_policy(arg: &Value) -> Option<(u32, u32, u32)> {
    let num = |key: &str| u32::try_from(arg[key].as_u64()?).ok();
    Some((num("timeoutMs")?, num("maxAttempts")?, num("backoffMs")?))
}

// Keep both direct tool recovery and supervisor reconciliation on one lease
// schedule. A missing field selects a default. Invalid fields never do.
fn policy(mut arg: Value) -> Value {
    for (key, value) in [("timeoutMs", 5000), ("maxAttempts", 2), ("backoffMs", 200)] {
        if arg.get(key).is_none() {
            arg[key] = value.into();
        }
    }
    let Some((timeout, attempts, backoff)) = receipt_policy(&arg) else {
        return Value::Null;
    };
    let lease = receipt_lease(timeout, attempts, backoff);
    if lease == 0 {
        return Value::Null;
    }
    json!({"timeoutMs":timeout,"maxAttempts":attempts,"backoffMs":backoff,"leaseMs":lease})
}

fn retry(arg: &Value) -> Result<Value> {
    let now = clock(&arg["now"])?;
    let (timeout, attempts, backoff) =
        receipt_policy(&arg["policy"]).context("invalid receipt policy")?;
    let attempt = u32::try_from(arg["attempt"].as_u64().unwrap_or_default()).unwrap_or_default();
    // Only absent statuses are ambiguous transport errors. A malformed status
    // cannot wrap into a retryable HTTP code or the transport sentinel (0).
    let status = if arg["timeout"] == true || (arg["status"].is_null() && arg["aborted"] != true) {
        0
    } else {
        arg["status"]
            .as_u64()
            .filter(|n| (100..=599).contains(n))
            .map_or(-1, |n| n as i32)
    };
    let mut cooldown = retry_at(arg, now);
    if cooldown.fract() != 0.0 || cooldown > MAX_SAFE as f64 {
        cooldown = 0.0;
    }
    let delay = receipt_retry(
        timeout,
        attempts,
        backoff,
        attempt,
        status,
        cooldown - now,
        clock(&arg["expires"])? - now,
    );
    let warning = if arg["timeout"] == true {
        "receipt_timeout"
    } else {
        "receipt_unavailable"
    };
    Ok(json!({"delay":delay,"cooldown":cooldown,"warning":warning}))
}

fn ticket(arg: &Value) -> &'static str {
    match arg["kind"].as_str() {
        Some("tool") if arg["answered"] == true => "settled",
        Some("tool") if arg["claimed"] == true && arg["next"] == false => "lookup",
        Some("continuation") if arg["next"] == true => "lookup",
        _ => "conflict",
    }
}

fn reservation(arg: &Value) -> &'static str {
    if arg["pending"] != true {
        return "settled";
    }
    if arg["active"] != true {
        "leader"
    } else if arg["token"] == true {
        "wait"
    } else {
        "cooldown"
    }
}

fn inspection(arg: &Value) -> &'static str {
    if arg["pending"] != true {
        return "settled";
    }
    if arg["active"] != true || arg["token"] != true {
        return "unknown";
    }
    if arg["role"] == "wait" {
        return "wait";
    }
    if arg["role"] != "leader" || arg["owns"] != true {
        return "unknown";
    }
    if arg["result"] == true {
        "commit"
    } else {
        "leader"
    }
}

fn verifies(arg: &Value) -> bool {
    if arg["matches"] != true {
        return false;
    }
    match arg["kind"].as_str() {
        Some("tool") => {
            arg["claim"] == true && matches!(arg["status"].as_str(), Some("resolved" | "failed"))
        }
        Some("continuation") => true,
        Some("supervisor") => matches!(
            arg["status"].as_str(),
            Some("succeeded" | "failed" | "denied" | "cancelled")
        ),
        _ => false,
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "payload" => {
            // Only a verified success may retain private output. A missing
            // archive never changes a known disposition into a retry.
            let (bytes, succeeded, archive): (u64, bool, bool) = serde_json::from_value(arg)?;
            match (bytes, succeeded, archive) {
                (0..=524_288, _, _) => "inline",
                (_, true, true) => "archive",
                _ => "unavailable",
            }
            .into()
        }
        "failure" => failure(&arg)?,
        "policy" if arg.is_object() => policy(arg),
        "visit" => {
            if arg["role"].is_null() {
                reservation(&arg).into()
            } else {
                inspection(&arg).into()
            }
        }
        "modelOptions" => valid_options(&arg).into(),
        "model" => model(&arg)?,
        "receiptLease" => receipt_policy(&arg)
            .map_or(0, |(timeout, attempts, backoff)| {
                receipt_lease(timeout, attempts, backoff)
            })
            .into(),
        "retry" => retry(&arg)?,
        "ticket" => ticket(&arg).into(),
        "reserve" => reservation(&arg).into(),
        "inspect" => inspection(&arg).into(),
        "verify" => verifies(&arg).into(),
        "poll" => (arg["delay"]
            .as_u64()
            .map_or(15, |d| d.saturating_mul(2).min(250)))
        .into(),
        "workers" => arg["count"].as_u64().unwrap_or_default().min(4).into(),
        _ => bail!("invalid recovery operation"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn external_payloads_require_both_success_and_an_archive() {
        for (succeeded, store) in [(false, true), (true, false), (false, false), (true, true)] {
            let disposition = |n| call("payload", json!([n, succeeded, store])).unwrap();
            assert_eq!(disposition(512 * 1024), "inline");
            assert_eq!(
                disposition(512 * 1024 + 1),
                if succeeded && store {
                    "archive"
                } else {
                    "unavailable"
                }
            );
        }
    }

    #[test]
    fn default_policy_and_followers_have_no_implicit_retry_authority() {
        assert_eq!(policy(json!({}))["leaseMs"], receipt_lease(5000, 2, 200));
        for invalid in [json!(false), json!(0), json!(4294967297_u64)] {
            assert!(policy(json!({"timeoutMs":invalid})).is_null());
        }
        let mut facts = json!({"pending":true,"active":false,"token":false});
        assert_eq!(call("visit", facts.clone()).unwrap(), "leader");
        facts["role"] = json!("wait");
        assert_eq!(call("visit", facts).unwrap(), "unknown");
    }

    #[test]
    fn operator_cooldown_preserves_longer_retry_after() {
        for (status, expected) in [
            (429, "limited"),
            (500, "unavailable"),
            (502, "unavailable"),
            (503, "unavailable"),
            (504, "unavailable"),
            (408, "uncertain"),
            (401, "blocked"),
            (501, "blocked"),
        ] {
            let v = failure(&json!({"status":status,"attempt":8,"now":1000})).unwrap();
            assert_eq!(v["kind"], expected);
            assert_eq!(
                v["retryAt"].as_f64(),
                (expected != "blocked").then_some(61000.)
            );
        }
        let v = failure(&json!({"status":429,"seconds":100,"attempt":4,"now":1000})).unwrap();
        assert_eq!(v["retryAt"].as_f64(), Some(101000.));
        let v = failure(&json!({"attempt":4,"now":1000})).unwrap();
        assert_eq!(v["kind"], "uncertain");
        assert_eq!(v["retryAt"].as_f64(), Some(9000.));
    }

    #[test]
    fn only_current_confirmed_unresolved_steps_can_retry() {
        let mut facts = json!({"leaseMs":10, "maxAttempts":2, "current":true, "now":20,
            "state":{"kind":"running","attempt":1,"retryAt":20}});
        let view = model(&facts).unwrap();
        assert_eq!(view["state"]["kind"], "uncertain");
        assert!(view["ticket"].is_null());
        facts["confirmed"] = json!(true);
        assert_eq!(model(&facts).unwrap()["ticket"]["attempt"], 2);
        facts["current"] = json!(false);
        let stale = model(&facts).unwrap();
        assert!(stale["ticket"].is_null());
        assert_eq!(stale["reconcile"], false);
        facts["current"] = json!(true);
        facts["maxAttempts"] = json!(1);
        let exhausted = model(&facts).unwrap();
        assert_eq!(exhausted["state"]["retryable"], false);
        assert!(exhausted["ticket"].is_null());
        assert_eq!(exhausted["reconcile"], true);
    }

    #[test]
    fn malformed_status_cannot_alias_a_retryable_code() {
        let mut facts = json!({"now":50,"expires":550,"attempt":1,
            "policy":{"timeoutMs":100,"maxAttempts":3,"backoffMs":10}});
        assert_eq!(retry(&facts).unwrap()["delay"], 10);
        facts["aborted"] = json!(true);
        assert_eq!(retry(&facts).unwrap()["delay"], 0);
        facts["aborted"] = json!(false);
        for status in [json!(false), json!(0), json!(4294967296_u64 + 503)] {
            facts["status"] = status;
            assert_eq!(retry(&facts).unwrap()["delay"], 0);
        }
        facts["status"] = json!(429);
        facts["seconds"] = json!(60);
        let result = retry(&facts).unwrap();
        assert_eq!(result["delay"], 0);
        assert_eq!(result["cooldown"].as_f64(), Some(60050.));
    }

    #[test]
    fn only_a_live_leader_can_settle_a_matching_receipt() {
        let mut facts = json!({"pending":true,"active":true,"token":false,"result":true});
        assert_eq!(reservation(&facts), "cooldown");
        facts["token"] = json!(true);
        facts["role"] = json!(reservation(&facts));
        assert_eq!(inspection(&facts), "wait");
        facts["active"] = json!(false);
        assert_eq!(inspection(&facts), "unknown");
        facts["role"] = json!(reservation(&facts));
        facts["active"] = json!(true);
        assert_eq!(inspection(&facts), "unknown");
        facts["owns"] = json!(true);
        assert_eq!(inspection(&facts), "commit");
        let mut reply = json!({"kind":"tool","matches":true,"claim":false,"status":"resolved"});
        assert!(!verifies(&reply));
        reply["claim"] = json!(true);
        assert!(verifies(&reply));
        reply["kind"] = json!("supervisor");
        reply["status"] = json!("unknown");
        assert!(!verifies(&reply));
        reply["status"] = json!("succeeded");
        assert!(verifies(&reply));
        reply["matches"] = json!(false);
        assert!(!verifies(&reply));
    }
}

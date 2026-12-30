//! Compatibility Host. Only lengths, negotiated capabilities and public
//! error tags cross the boundary. Ownership and authorization stay local.
use super::requests::valid_text;
use crate::decisions::inbox;
use serde_json::{Value, json};

pub(super) const SESSION_LIMIT: u64 = 128;
const ADMISSION: &[&str] = &[
    "RUNTIME_CANCELLED",
    "RUNTIME_BUSY",
    "RUNTIME_CLOSED",
    "RUNTIME_CONFIG_CHANGED",
];

pub(super) fn lease(ms: &Value) -> Value {
    match ms.as_u64() {
        Some(n @ 3000..=86_400_000) => json!({"poll":n / 3,"errors":ADMISSION}),
        _ => Value::Null,
    }
}

pub(super) fn admit(arg: &Value) -> bool {
    valid_text(&arg["text"]) && matches!(arg["session"].as_u64(), Some(0..=SESSION_LIMIT))
}

/// An admission error after handoff says nothing about whether the worker
/// executed. Only an authenticated terminal event can establish that outcome.
pub(super) fn failure(arg: &Value) -> Value {
    if arg["stopping"] == true && arg["dispatched"] == false {
        return json!({"status":"cancelled","report":false});
    }
    let admission = arg["pooled"] == true && arg["dispatched"] == false;
    let status = match arg["code"].as_str() {
        Some("RUNTIME_CANCELLED") if admission => "cancelled",
        Some(code) if admission && ADMISSION.contains(&code) => "failed",
        _ => "interrupted",
    };
    json!({"status":status,"report":true})
}

pub(super) fn controls() -> Value {
    json!({
        "injection":["promptInjection"],
        "approve":["submitControl","approve"],
        "answer":["submitControl","answer"],
        "steer":["submitControl","steer"],
        "cancel":["submitControl","cancel"]
    })
}

/// Called after all asynchronous guards and the lease heartbeat. Fail closed
/// on an unrecognized persisted operation, even if its body is well formed.
pub(super) fn dispatch(arg: &Value) -> &'static str {
    if arg["current"] != true || arg["live"] != true {
        return "STALE_LEASE";
    }
    match arg["kind"].as_str() {
        Some("injection") => {
            if inbox::call("supports", arg["injection"].clone()).is_ok_and(|v| v == true) {
                "inject"
            } else {
                "UNSUPPORTED"
            }
        }
        Some("steer") if arg["steer"] != true => "UNSUPPORTED",
        Some("steer") if arg["sameTurn"] != true => "STALE_LEASE",
        Some("steer") => "steer",
        Some("cancel") => "cancel",
        Some("approve" | "answer") => "resolve",
        _ => "CONFLICT",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn admission_limits_preserve_utf16_counts() {
        assert!(lease(&json!(2999)).is_null());
        assert!(lease(&json!(86_400_001)).is_null());
        assert_eq!(lease(&json!(3002))["poll"], 1000);
        assert!(admit(&json!({"text":20000,"session":128})));
        for (text, session) in [(0, 0), (20001, 20), (1, 129)] {
            assert!(!admit(&json!({"text":text,"session":session})));
        }
        assert!(!admit(&json!({"session":0})));
    }

    #[test]
    fn pooled_failure_tags_cannot_prove_non_execution_after_handoff() {
        for code in ADMISSION {
            let mut state = json!({"pooled":true,"dispatched":false,"code":code});
            let expected = if *code == "RUNTIME_CANCELLED" {
                "cancelled"
            } else {
                "failed"
            };
            assert_eq!(failure(&state)["status"], expected);
            state["dispatched"] = true.into();
            assert_eq!(failure(&state)["status"], "interrupted");
            state["stopping"] = true.into();
            assert_eq!(
                failure(&state),
                json!({"status":"interrupted","report":true})
            );
            state["dispatched"] = false.into();
            assert_eq!(
                failure(&state),
                json!({"status":"cancelled","report":false})
            );
        }
        assert_eq!(
            failure(&json!({"pooled":false,"dispatched":false,"code":"RUNTIME_BUSY"}))["status"],
            "interrupted"
        );
    }

    #[test]
    fn controls_need_live_authority_and_current_negotiation() {
        for (kind, checks) in controls().as_object().unwrap() {
            assert!(!checks.as_array().unwrap().is_empty());
            let mut arg = json!({"current":true,"live":true,"kind":kind,"steer":true,"sameTurn":true,
                "injection":[null,true,false,true]});
            assert!(matches!(
                dispatch(&arg),
                "inject" | "steer" | "cancel" | "resolve"
            ));
            arg["live"] = false.into();
            assert_eq!(dispatch(&arg), "STALE_LEASE");
        }
        let mut arg = json!({"current":true,"live":true,"kind":"steer","steer":true});
        assert_eq!(dispatch(&arg), "STALE_LEASE");
        arg["kind"] = "injection".into();
        arg["injection"] = json!([false, true, true, true]);
        assert_eq!(dispatch(&arg), "UNSUPPORTED");
        arg["kind"] = "constructor".into();
        assert_eq!(dispatch(&arg), "CONFLICT");
    }
}

//! The compatibility Host and supervisor observe only validated run facts.
//! Message bodies, credentials and provider-specific diagnostics stay local.
use super::{INCOMPLETE, OUTCOMES, incomplete, terminal};
use serde_json::{Value, json};

const MILESTONES: &[&str] = &[
    "execution.prepared",
    "run.input_accepted",
    "usage.observed",
    "tool.completed",
    "run.closed",
];
const MESSAGES: &[&str] = &["message.delta", "message.completed"];

pub fn contract() -> Value {
    json!({
        "events":([MILESTONES,MESSAGES,&["diagnostic"]].concat()),
        "incomplete":INCOMPLETE, "outcomes":OUTCOMES, "statuses":([OUTCOMES,super::LEGACY].concat())
    })
}

/// A commentary frame is private. A custom phase may be public in v1 but
/// only a non-blank final answer can set first-answer latency.
pub fn observe(arg: &Value) -> Value {
    let kind = arg["kind"].as_str().unwrap_or_default();
    let message = MESSAGES.contains(&kind)
        && arg["assistant"] == true
        && arg["commentary"] != true
        && arg["text"].is_boolean();
    let first = message && arg["final"] == true && arg["text"] == true && arg["seen"] != true;
    let mut failure = arg["failure"].as_str();
    match kind {
        "diagnostic" => {
            if let Some(code) = arg["code"].as_str().filter(|code| incomplete(code)) {
                failure = Some(code);
            }
        }
        "run.closed" if arg["confirmed"] != true => failure = Some("cleanup_unconfirmed"),
        "run.closed" if failure.is_none() => {
            failure = arg["outcome"]
                .as_str()
                .filter(|s| OUTCOMES.contains(s) && *s != "succeeded");
        }
        _ => (),
    }
    json!({"publish":message, "first":first,"failure":failure,
        "snapshot":first || MILESTONES.contains(&kind) || (failure.is_some() && kind=="diagnostic"),
        "status":terminal(&arg["outcome"],arg["confirmed"]==true,failure.is_some_and(incomplete))})
}

pub fn supervisor() -> Value {
    let mut routes = json!({});
    for (name, target, fields) in [
        ("readRunMetrics", "metrics", &["runId"][..]),
        ("reconcileRun", "tools", &["runId"]),
        ("checkDelivery", "delivery", &["runId"]),
        ("listCapabilities", "registry", &[]),
        (
            "setCapability",
            "registry",
            &["id", "kind", "enabled", "stopActive", "revision"],
        ),
        (
            "draftSkill",
            "checks",
            &["runId", "proposal", "clientRequestId"],
        ),
        ("readSkillDraft", "checks", &["draftId"]),
        ("reviewSkill", "checks", &["draftId", "revision", "approve"]),
    ] {
        routes[name] = json!({"fields":fields,"target":target});
    }
    routes
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn diagnostics_override_success_and_cleanup_overrides_diagnostics() {
        let failure = observe(&json!({"kind":"diagnostic","code":"answer.incomplete.context"}));
        assert_eq!(failure["snapshot"], true);
        let mut close = json!({"kind":"run.closed","failure":failure["failure"],"confirmed":true,"outcome":"succeeded"});
        assert_eq!(observe(&close)["status"], "interrupted");
        close["confirmed"] = false.into();
        assert_eq!(observe(&close)["failure"], "cleanup_unconfirmed");
        assert_eq!(
            observe(&json!({"kind":"diagnostic","code":"private error"}))["failure"],
            Value::Null
        );
    }
    #[test]
    fn only_first_nonblank_final_sets_latency() {
        let mut message = json!({"kind":"message.delta","assistant":true,"text":true,"final":true});
        assert_eq!(observe(&message)["first"], true);
        message["seen"] = true.into();
        assert_eq!(observe(&message)["snapshot"], false);
        message["commentary"] = true.into();
        assert_eq!(observe(&message)["publish"], false);
    }
}

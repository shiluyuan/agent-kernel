//! Model precedence and portable continuation rules shared by the worker,
//! client admission and native resume. The host retains all credential values,
//! account identifiers, environment names, session IDs and route digests.
use crate::{gateway::effort::validate_effort, policy::context};
use anyhow::{Result, bail};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub(crate) mod sdk;

pub fn requested<T>(model_ref: Option<T>, model: Option<T>) -> Option<T> {
    model_ref.or(model)
}

/// Native resolution supplies borrowed names. A binding can instead pass
/// source labels and apply the result to its private configuration locally.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Selection<T> {
    pub model: T,
    pub provider: Option<T>,
    pub effort: Option<T>,
}

impl<T> Selection<T> {
    pub fn with_profile(self, profile: Option<Self>) -> Self {
        match profile {
            Some(defaults) => Self {
                model: defaults.model,
                provider: self.provider.or(defaults.provider),
                effort: self.effort.or(defaults.effort),
            },
            None => self,
        }
    }
}

pub fn validate_selection(effort: Option<&str>, supported: &[String]) -> Result<()> {
    if let Some(value) = effort {
        validate_effort(value)?;
        anyhow::ensure!(
            supported.is_empty() || supported.iter().any(|v| v == value),
            "reasoningEffort is not supported by model profile"
        );
    }
    Ok(())
}

pub fn validate_efforts(default: Option<&str>, supported: &[String]) -> Result<()> {
    for value in supported {
        validate_effort(value)?;
    }
    if let Some(value) = default {
        validate_effort(value)?;
        anyhow::ensure!(
            supported.is_empty() || supported.iter().any(|level| level == value),
            "default reasoning effort is not supported by model profile"
        );
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Route {
    backend: String,
    agent: bool,
    model_ref: bool,
    model: bool,
}

impl Route {
    fn plan(self) -> Value {
        let builtin = matches!(self.backend.as_str(), "codex" | "dsh" | "claude");
        let table = match self.backend.as_str() {
            "bridge-v1" => "bridgeAgents",
            _ if self.agent => "acpAgents",
            _ => "backends",
        };
        json!({
            "table": table,
            "selector": requested(self.model_ref.then_some("modelRef"), self.model.then_some("model")),
            "mapApiKey": builtin,
            "perTurnRequirements": builtin,
            "temporarySteering": self.backend == "dsh",
        })
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sources {
    profile: bool,
    provider: bool,
    default_provider: bool,
    effort: Option<String>,
    default_effort: Option<String>,
    #[serde(default)]
    supported: Vec<String>,
}

impl Sources {
    fn select(self) -> Result<Selection<&'static str>> {
        validate_efforts(self.default_effort.as_deref(), &self.supported)?;
        let from_request = Selection {
            model: "request",
            provider: self.provider.then_some("request"),
            effort: self.effort.as_ref().map(|_| "request"),
        };
        let selected = from_request.with_profile(self.profile.then_some(Selection {
            model: "profile",
            provider: self.default_provider.then_some("profile"),
            effort: self.default_effort.as_ref().map(|_| "profile"),
        }));
        let effort = match selected.effort {
            Some("profile") => self.default_effort,
            _ => self.effort,
        };
        validate_selection(effort.as_deref(), &self.supported)?;
        Ok(selected)
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Continuation {
    pub same_owner: bool,
    pub same_actor: bool,
    pub same_session: bool,
    pub history: bool,
    pub transcript: bool,
}

impl Continuation {
    pub fn source(&self) -> &'static str {
        match (
            self.same_owner && self.same_actor && self.same_session,
            self.history,
            self.transcript,
        ) {
            (false, _, _) => "scope",
            (_, true, true) => "conflict",
            (_, _, true) => "transcript",
            _ => "history",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Admission {
    pub replacing: bool,
    pub current: bool,
    pub occupied: bool,
    pub identical: bool,
    pub full: bool,
    pub cancelled: bool,
}

impl Admission {
    pub fn rejection(&self) -> Option<&'static str> {
        match (self.replacing, self.occupied) {
            (true, _) if !self.current => Some("RUNTIME_UNKNOWN_LEASE"),
            (false, true) if !self.identical => Some("RUNTIME_PROFILE_CONFLICT"),
            (false, true) => Some("RUNTIME_SESSION_BUSY"),
            (false, _) if self.full => Some("RUNTIME_MANAGER_LIMIT"),
            _ if self.cancelled => Some("RUNTIME_CANCELLED"),
            _ => None,
        }
    }
}

pub(super) fn start((plan, native, history): (bool, bool, bool)) -> &'static str {
    match (plan, native, history) {
        (true, _, _) => "contextPlan",
        (_, true, _) => "nativeSessionId",
        (_, _, true) => "history",
        _ => "ok",
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "sdk.dsh" => sdk::dsh(arg)?,
        "sdk.claude" => sdk::claude(),
        "route" => serde_json::from_value::<Route>(arg)?.plan(),
        "model" => serde_json::to_value(serde_json::from_value::<Sources>(arg)?.select()?)?,
        "effort" => {
            let (model, effort): (bool, String) = serde_json::from_value(arg)?;
            (model && validate_effort(&effort).is_ok()).into()
        }
        "admission" => serde_json::from_value::<Admission>(arg)?.rejection().into(),
        "continue" => serde_json::from_value::<Continuation>(arg)?.source().into(),
        "start" => start(serde_json::from_value(arg)?).into(),
        "history" => {
            let (count, bytes): (usize, usize) = serde_json::from_value(arg)?;
            context::valid_history_limit(bytes, count).into()
        }
        _ => bail!("unknown routing operation"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn override_fields_do_not_erase_profile_defaults() {
        let selected = Selection {
            model: requested(Some("alias"), Some("fallback")).unwrap(),
            provider: Some("override"),
            effort: None,
        }
        .with_profile(Some(Selection {
            model: "wire",
            provider: Some("default"),
            effort: Some("medium"),
        }));
        assert_eq!(
            selected,
            Selection {
                model: "wire",
                provider: Some("override"),
                effort: Some("medium")
            }
        );
        assert!(validate_selection(Some("high"), &["low".into()]).is_err());
        assert!(validate_selection(Some("other"), &[]).is_err());
    }

    #[test]
    fn mismatched_scope_and_stale_leases_take_precedence() {
        let mut continuation = Continuation {
            same_owner: true,
            same_actor: false,
            same_session: true,
            history: true,
            transcript: true,
        };
        assert_eq!(continuation.source(), "scope");
        continuation.same_actor = true;
        assert_eq!(continuation.source(), "conflict");
        let mut permit = Admission {
            replacing: true,
            current: false,
            occupied: true,
            identical: false,
            full: true,
            cancelled: false,
        };
        assert_eq!(permit.rejection(), Some("RUNTIME_UNKNOWN_LEASE"));
        permit.current = true;
        assert_eq!(permit.rejection(), None);
        assert_eq!(call("history", json!([128, 262144])).unwrap(), true);
        assert_eq!(call("history", json!([128, 262145])).unwrap(), false);
    }
}

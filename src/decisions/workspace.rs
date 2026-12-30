//! Workspace turn compatibility, response authority and idempotency. The
//! adapter retains all identifiers, prompt text, answers and pending calls.
use anyhow::{Result, bail};
use serde::Deserialize;
use serde_json::Value;

mod host;
mod http;
mod private;
mod requests;
mod routes;

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub mode: Option<String>,
    pub resume: bool,
    pub references: bool,
    pub skills: bool,
    pub model: bool,
    pub revision: bool,
    pub memory: bool,
    pub revise: bool,
    pub required: bool,
    pub supported: bool,
    pub pinned: bool,
    pub text_valid: bool,
    pub text_empty: bool,
}

impl Turn {
    pub fn rejection(&self) -> Option<&'static str> {
        let attach = self.references
            || self.skills
            || self.model
            || self.revision
            || self.memory
            || self.required;
        match self.mode.as_deref() {
            Some("send" | "queue" | "insert") => (),
            _ => return Some("INVALID_INPUT"),
        }
        if self.resume && (attach || self.mode.as_deref() != Some("send")) {
            return Some("UNSUPPORTED");
        }
        if !(self.text_valid || (self.text_empty && self.references)) {
            return Some("INVALID_INPUT");
        }
        if !self.supported {
            return Some("UNSUPPORTED");
        }
        if self.pinned && !self.revision {
            return Some("CONFLICT");
        }
        if self.mode.as_deref() == Some("insert") && (attach || self.revise) {
            return Some("UNSUPPORTED");
        }
        None
    }
}

/// A cached request is checked before the offer. A successfully answered
/// request may already have been removed from the list of open offers.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Response {
    pub active: bool,
    pub identified: bool,
    pub option: bool,
    pub answers: bool,
    pub replay: Option<bool>,
    pub count: usize,
    pub busy: bool,
    pub offer: Option<String>,
    pub offered: bool,
    pub queued: bool,
}

impl Response {
    pub fn action(&self) -> &'static str {
        if !self.active {
            return "BUSY";
        }
        if !self.identified || self.option == self.answers {
            return "INVALID";
        }
        if let Some(same) = self.replay {
            return if same { "replay" } else { "CONFLICT" };
        }
        if self.offer.is_none() {
            return if self.queued { "STALE_LEASE" } else { "DENIED" };
        }
        if self.busy || self.count >= 256 {
            return "BUSY";
        }
        match self.offer.as_deref() {
            Some("approval.requested") if self.option && self.offered => "approve",
            Some("interaction.requested") if self.answers => "answer",
            _ => "DENIED",
        }
    }
}

pub fn call(op: &str, arg: Value) -> Result<Value> {
    Ok(match op {
        "lease" => host::lease(&arg),
        "admit" => host::admit(&arg).into(),
        "failure" => host::failure(&arg),
        "dispatch" => host::dispatch(&arg).into(),
        "single" => private::single(),
        "preferences" => private::preferences(),
        "preferenceHttp" => private::preference_http(),
        "go" => routes::go(),
        "tokenStep" => routes::token_step(&arg),
        "records" => private::records(),
        "service" => routes::contract(),
        "http" => http::contract(),
        "options" => routes::options(&arg).into(),
        "budget" => routes::budget(&arg).into(),
        "notes" => {
            let (bytes, messages, costs): (usize, usize, Vec<usize>) = serde_json::from_value(arg)?;
            routes::notes(bytes, messages, &costs).into()
        }
        "fields" => requests::fields(),
        "submit" | "control" | "draft" | "reorder" => requests::rejection(op, &arg).into(),
        "turn" => serde_json::from_value::<Turn>(arg)?.rejection().into(),
        "response" => serde_json::from_value::<Response>(arg)?.action().into(),
        _ => bail!("invalid workspace operation"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn turn_modes_are_exclusive_with_attached_context() {
        let mut turn = Turn {
            mode: Some("send".into()),
            text_empty: true,
            references: true,
            supported: true,
            ..Turn::default()
        };
        assert_eq!(turn.rejection(), None);
        turn.pinned = true;
        assert_eq!(turn.rejection(), Some("CONFLICT"));
        turn.revision = true;
        assert_eq!(turn.rejection(), None);
        turn.mode = Some("insert".into());
        assert_eq!(turn.rejection(), Some("UNSUPPORTED"));
        turn.mode = Some("queue".into());
        assert_eq!(turn.rejection(), None);
        turn.resume = true;
        assert_eq!(turn.rejection(), Some("UNSUPPORTED"));
    }

    #[test]
    fn response_cannot_gain_authority_from_a_retry_or_different_offer() {
        let mut r = Response {
            active: true,
            identified: true,
            option: true,
            answers: false,
            replay: None,
            count: 0,
            busy: false,
            offer: None,
            offered: true,
            queued: true,
        };
        assert_eq!(r.action(), "STALE_LEASE");
        r.queued = false;
        assert_eq!(r.action(), "DENIED");
        r.offer = Some("interaction.requested".into());
        assert_eq!(r.action(), "DENIED");
        r.offer = Some("approval.requested".into());
        assert_eq!(r.action(), "approve");
        r.count = 256;
        assert_eq!(r.action(), "BUSY");
        r.offer = None;
        r.replay = Some(true);
        assert_eq!(r.action(), "replay");
        r.replay = Some(false);
        assert_eq!(r.action(), "CONFLICT");
        r.active = false;
        assert_eq!(r.action(), "BUSY");
    }
}

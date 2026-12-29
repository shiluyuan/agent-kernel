//! Product-supplied, independently authorized portable history. No API here
//! starts a Worker or issues a tool request. Rendered facts are text only.
use crate::{
    app::ResolvedApp,
    store::{canonical, digest, id},
    turn::Lease,
};
use agent_kernel::{
    config::HistoryMessage,
    decisions::{
        routing::Continuation,
        transcript::{self, MAX_SEGMENTS, SEGMENT_BYTES},
    },
    policy::context::{
        CONTENT_CHARS, HISTORY_BYTES, HISTORY_MESSAGES, TokenWindow, valid_history_limit,
    },
    protocol,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashSet};

fn call_id(v: &Value) -> Result<&str> {
    let id = v["callId"]
        .as_str()
        .context("INVALID_TRANSCRIPT text field")?;
    ensure!(
        !id.trim().is_empty() && id.encode_utf16().count() <= 256,
        "INVALID_TRANSCRIPT call identifier"
    );
    Ok(id)
}

/// Offline conversion of trusted v1 records, including historical approval
/// labels. This function confers no permission. Use Snapshot for migration.
pub fn transcript_to_history(segments: &[Value]) -> Result<Vec<HistoryMessage>> {
    ensure!(segments.len() <= MAX_SEGMENTS, "TRANSCRIPT_LIMIT");
    let mut messages = Vec::new();
    let mut bytes = 2;
    for s in segments {
        let rendered = transcript::render(s, canonical)?;
        let m = HistoryMessage {
            role: rendered.role,
            content: rendered.content,
            agent_id: rendered.agent_id,
        };
        bytes += serde_json::to_vec(&m)?.len() + usize::from(!messages.is_empty());
        ensure!(bytes <= HISTORY_BYTES, "HISTORY_LIMIT");
        messages.push(m);
    }
    Ok(messages)
}

/// A trusted product adapter obtains this view from its current authorization
/// source. Record IDs name immutable, separately redacted public projections.
/// Never deserialize a grant from end-user input.
#[derive(Clone)]
pub struct Grant {
    pub owner: String,
    pub actor: String,
    pub session: String,
    pub domain: String,
    pub history_revision: String,
    pub target_revision: String,
    pub visible: BTreeSet<String>,
}

pub struct Record {
    pub id: String,
    pub segment: Value,
}

/// A sealed projection omits native session IDs, hidden messages, old
/// approvals, role instructions, and all ungranted records. No source
/// transcript or active tool state is retained.
pub struct Snapshot {
    auth: Grant,
    messages: Vec<HistoryMessage>,
    history_digest: String,
}

impl Snapshot {
    pub fn history_digest(&self) -> &str {
        &self.history_digest
    }

    pub fn capture(grant: &Grant, records: &[Record]) -> Result<Self> {
        for key in [
            &grant.owner,
            &grant.actor,
            &grant.session,
            &grant.domain,
            &grant.history_revision,
            &grant.target_revision,
        ] {
            id(key, false)?;
        }
        ensure!(
            records.len() <= MAX_SEGMENTS && grant.visible.len() <= records.len(),
            "TRANSCRIPT_LIMIT"
        );
        let mut seen = HashSet::new();
        let mut calls = HashSet::new();
        let mut pending = HashSet::new();
        let mut segments = Vec::new();
        let mut bytes = 0;
        for r in records {
            if !grant.visible.contains(&r.id) {
                continue;
            }
            id(&r.id, false)?;
            ensure!(seen.insert(&r.id), "DUPLICATE_RECORD");
            let v = &r.segment;
            match v["kind"].as_str() {
                Some("approval") => continue,
                Some("tool-call") => {
                    let key = call_id(v)?;
                    ensure!(calls.insert(key), "DUPLICATE_TOOL");
                    pending.insert(key);
                }
                Some("tool-result") => {
                    ensure!(
                        matches!(
                            v["status"].as_str(),
                            Some("succeeded" | "failed" | "denied" | "cancelled")
                        ) && pending.remove(call_id(v)?),
                        "EFFECT_UNKNOWN"
                    );
                }
                Some("message" | "prompt-injection" | "artifact" | "file-diff") => {}
                _ => bail!("INVALID_TRANSCRIPT unknown projection"),
            }
            let len = serde_json::to_vec(v)?.len();
            bytes += len;
            ensure!(
                len <= SEGMENT_BYTES && bytes <= HISTORY_BYTES,
                "TRANSCRIPT_LIMIT"
            );
            segments.push(v.clone());
        }
        ensure!(
            seen.len() == grant.visible.len(),
            "HISTORY_REVISION_CHANGED"
        );
        ensure!(pending.is_empty(), "EFFECT_UNKNOWN");
        let messages = transcript_to_history(&segments)?;
        ensure!(
            messages.len() <= HISTORY_MESSAGES
                && messages
                    .iter()
                    .all(|m| m.content.chars().count() <= CONTENT_CHARS),
            "HISTORY_LIMIT"
        );
        let history_digest = digest(&json!([grant.history_revision, grant.visible, messages]))?;
        Ok(Self {
            auth: grant.clone(),
            messages,
            history_digest,
        })
    }

    /// Reauthorize at preview and again immediately before dispatch. Supply
    /// only the fresh target execution. Provider IDs and old route fields
    /// must never be copied into it from the source execution.
    pub fn attach(
        &self,
        app: &ResolvedApp,
        current: &Grant,
        lease: &Lease,
        spec: &Value,
        max_input_tokens: u32,
        reserve_tokens: u32,
    ) -> Result<Value> {
        let profile = app.profile(None)?;
        let source = Continuation {
            same_owner: self.auth.owner == current.owner && current.owner == lease.owner_id,
            same_actor: self.auth.actor == current.actor,
            same_session: self.auth.session == current.session
                && current.session == lease.session_id,
            history: spec.get("history").is_some(),
            transcript: true,
        };
        ensure!(
            source.source() == "transcript"
                && self.auth.domain == current.domain
                && profile.identity_domain == current.domain,
            "CONTINUATION_SCOPE"
        );
        ensure!(
            self.auth.history_revision == current.history_revision
                && self.auth.visible == current.visible,
            "HISTORY_REVISION_CHANGED"
        );
        ensure!(
            self.auth.target_revision == current.target_revision
                && current.target_revision == app.revision(),
            "PROFILE_REVISION_CHANGED"
        );
        // Verify the entire target, including the role, skill text, transport
        // choices, required capabilities and lease. No source field survives.
        let input = spec["input"].as_str().context("INVALID_INPUT")?;
        let envelope: Value;
        let user_input = if app
            .definition()
            .manifest()
            .skills
            .iter()
            .any(|skill| skill.delivery == "instructions-only")
        {
            envelope = serde_json::from_str(input).context("INVALID_INPUT")?;
            envelope["userInput"].as_str().context("INVALID_INPUT")?
        } else {
            input
        };
        let mut out = app.worker_spec(lease, None, user_input, None)?;
        ensure!(*spec == out, "CONTINUATION_CONFLICT");
        let history_bytes = serde_json::to_vec(&self.messages)?.len();
        ensure!(
            valid_history_limit(history_bytes, self.messages.len()),
            "HISTORY_LIMIT"
        );
        let mut input_bytes = input.len() + spec["systemPrompt"].as_str().map_or(0, str::len);
        if !self.messages.is_empty() {
            input_bytes +=
                history_bytes + "Earlier conversation (JSON):\n\n\nCurrent user message:\n".len();
        }
        ensure!(
            TokenWindow::new(max_input_tokens.into(), reserve_tokens.into())
                .and_then(|w| w.remaining(input_bytes as u64))
                .is_some(),
            "CONTEXT_BUDGET_EXCEEDED"
        );
        out["history"] = json!(self.messages);
        ensure!(protocol::params("run.start", &out), "INVALID_INPUT");
        Ok(out)
    }
}

//! Bounded, host-authorized conversation snapshots. The worker never reads a
//! transcript by ID or treats a historical tool receipt as a fresh operation.
use crate::{
    attachments::Attachment,
    config::{HistoryMessage, Input},
    policy::context::{
        CONTENT_CHARS, HISTORY_BYTES, HISTORY_MESSAGES, ID_CHARS, TokenWindow, context_append,
        valid_history_limit,
    },
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ContextPlan {
    pub actor_id: String,
    /// Host generation for credentials, grants, system prompt and tool set.
    pub binding_revision: String,
    /// Immutable revision of exactly the authorized snapshot, after edits.
    pub history_revision: String,
    pub budget: Budget,
    pub turns: Vec<Turn>,
    pub summary: Option<Summary>,
    pub fork_at_turn_id: Option<String>,
    pub previous: Option<Previous>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Budget {
    pub max_tokens: u32,
    pub reserve_tokens: u32,
    #[serde(default)]
    pub overhead_tokens: u32,
    pub max_messages: Option<usize>,
    pub max_history_bytes: Option<usize>,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Turn {
    pub id: String,
    pub user: String,
    pub assistant: String,
    pub agent_id: Option<String>,
    #[serde(default)]
    pub tools: Vec<ToolPair>,
}

/// Call and settled result share one ID. No pending or ambiguous effects.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolPair {
    pub call_id: String,
    pub name: String,
    #[serde(default)]
    pub input: Value,
    pub status: ToolStatus,
    #[serde(default)]
    pub output: Value,
}

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolStatus {
    Succeeded,
    Failed,
    Denied,
}

#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Summary {
    pub through_turn_id: String,
    pub history_revision: String,
    pub text: String,
}

/// Only supply this record after committing a successful, clean previous
/// execution. Host authentication and an exclusive session lease are required.
#[derive(Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Previous {
    pub native_session_id: String,
    pub actor_id: String,
    pub session_id: String,
    pub workspace_ref: String,
    pub policy_ref: String,
    pub bot_ref: Option<String>,
    pub binding_revision: String,
    pub history_revision: String,
    pub through_turn_id: String,
    pub context_tokens: Option<u32>,
    pub backend: String,
    pub agent_ref: Option<String>,
    pub model: Option<String>,
    pub model_ref: Option<String>,
    pub provider_ref: Option<String>,
    pub reasoning_effort: Option<String>,
    pub mode_id: Option<String>,
    pub credential_ref: Option<String>,
    pub extension_revision: Option<u64>,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Action {
    Fresh,
    Resume,
    Replay,
    Fork,
}

/// Safe for an admission receipt. Neither native IDs nor prompt text appear.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContextReport {
    pub action: Action,
    pub reason: &'static str,
    pub kept_turns: usize,
    pub omitted_turns: usize,
    pub summarized_turns: usize,
    pub history_bytes: usize,
    pub messages: usize,
    pub input_tokens: usize,
    pub reserve_tokens: u32,
    pub token_counter: &'static str,
}

pub struct Selection {
    pub native_session_id: Option<String>,
    pub history: Vec<HistoryMessage>,
    pub report: ContextReport,
}

pub(crate) fn render(history: &str, input: &str) -> String {
    format!("Earlier conversation (JSON):\n{history}\n\nCurrent user message:\n{input}")
}

pub(crate) fn prepare(
    spec: &mut Input,
    features: &[String],
    registry_revision: Option<u64>,
) -> Result<Option<ContextReport>> {
    let Some(plan) = spec.context_plan.take() else {
        return Ok(None);
    };
    let selected = plan.select(
        spec,
        features.iter().any(|f| f == "native-resume"),
        registry_revision,
        None,
    )?;
    spec.history = selected.history;
    spec.native_session_id = selected.native_session_id;
    Ok(Some(selected.report))
}

fn id(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= ID_CHARS
}

fn text(s: &str) -> bool {
    !s.trim().is_empty() && s.chars().count() <= CONTENT_CHARS
}

fn message(role: &str, content: String, agent_id: Option<String>) -> HistoryMessage {
    HistoryMessage {
        role: role.into(),
        content,
        agent_id,
    }
}

impl Turn {
    fn messages(&self) -> Vec<HistoryMessage> {
        let mut result = vec![message("user", self.user.clone(), None)];
        for pair in &self.tools {
            let call = json!({"callId":pair.call_id,"name":pair.name,"input":pair.input});
            let reply = json!({"callId":pair.call_id,"status":pair.status,"output":pair.output});
            result.push(message(
                "assistant",
                format!("[Recorded tool call] {call}"),
                self.agent_id.clone(),
            ));
            result.push(message(
                "assistant",
                format!("[Recorded tool result] {reply}"),
                self.agent_id.clone(),
            ));
        }
        result.push(message(
            "assistant",
            self.assistant.clone(),
            self.agent_id.clone(),
        ));
        result
    }
}

impl ContextPlan {
    fn validate(&self, spec: &Input) -> Result<(usize, TokenWindow)> {
        ensure!(
            spec.history.is_empty() && spec.native_session_id.is_none(),
            "context_conflicting_source"
        );
        ensure!(
            id(&self.actor_id) && id(&self.binding_revision) && id(&self.history_revision),
            "context_invalid_binding"
        );
        if let Some(p) = &self.previous {
            ensure!(
                p.actor_id == self.actor_id
                    && p.workspace_ref == spec.workspace_ref
                    && p.session_id == spec.session_id
                    && p.policy_ref == spec.policy_ref
                    && p.bot_ref == spec.bot_ref,
                "context_scope_mismatch"
            );
            ensure!(
                id(&p.native_session_id)
                    && id(&p.binding_revision)
                    && id(&p.history_revision)
                    && id(&p.through_turn_id),
                "context_invalid_binding"
            );
        }
        let b = &self.budget;
        let window = TokenWindow::new(b.max_tokens.into(), b.reserve_tokens.into())
            .context("context_invalid_budget")?;
        ensure!(
            valid_history_limit(
                b.max_history_bytes.unwrap_or(HISTORY_BYTES),
                b.max_messages.unwrap_or(HISTORY_MESSAGES),
            ),
            "context_invalid_budget"
        );
        ensure!(self.turns.len() <= 1024, "context_turn_limit");
        let mut turns = HashSet::new();
        for turn in &self.turns {
            ensure!(
                id(&turn.id)
                    && turns.insert(&turn.id)
                    && text(&turn.user)
                    && text(&turn.assistant)
                    && turn.agent_id.as_deref().is_none_or(id),
                "context_invalid_turn"
            );
            let mut calls = HashSet::new();
            ensure!(
                turn.tools.len() <= 63
                    && turn.tools.iter().all(|tool| id(&tool.call_id)
                        && id(&tool.name)
                        && calls.insert(&tool.call_id)),
                "context_invalid_tool_pair"
            );
        }
        if let Some(s) = &self.summary {
            ensure!(
                id(&s.through_turn_id) && id(&s.history_revision) && text(&s.text),
                "context_invalid_summary"
            );
        }
        let end = match &self.fork_at_turn_id {
            Some(at) => self
                .turns
                .iter()
                .position(|turn| turn.id == *at)
                .map(|n| n + 1)
                .context("context_unknown_fork")?,
            None => self.turns.len(),
        };
        Ok((end, window))
    }

    fn decide(
        &self,
        spec: &Input,
        native: bool,
        revision: Option<u64>,
        available: usize,
    ) -> (Action, &'static str) {
        if self.fork_at_turn_id.is_some() {
            return (Action::Fork, "explicit_fork");
        }
        let Some(p) = &self.previous else {
            return if self.turns.is_empty() {
                (Action::Fresh, "empty_history")
            } else {
                (Action::Replay, "portable_history")
            };
        };
        if p.history_revision != self.history_revision
            || self
                .turns
                .last()
                .is_none_or(|turn| p.through_turn_id != turn.id)
        {
            return (Action::Fork, "history_changed");
        }
        if p.binding_revision != self.binding_revision
            || p.extension_revision != revision
            || p.credential_ref != spec.credential_ref
        {
            return (Action::Replay, "binding_changed");
        }
        if p.backend != spec.backend
            || p.agent_ref != spec.agent_ref
            || p.model != spec.model
            || p.model_ref != spec.model_ref
            || p.provider_ref != spec.provider_ref
            || p.reasoning_effort != spec.reasoning_effort
            || p.mode_id != spec.mode_id
        {
            return (Action::Replay, "route_changed");
        }
        if !native {
            return (Action::Replay, "native_unavailable");
        }
        if !p
            .context_tokens
            .is_some_and(|n| n > 0 && n as usize <= available)
        {
            return (Action::Replay, "native_budget");
        }
        (Action::Resume, "binding_matched")
    }

    /// Plan without I/O. Pass the resolved execution, effective native-resume
    /// capability and active registry revision. A custom counter receives the
    /// complete rendered user prompt, system prompt and each text attachment
    /// separately. Without one, budget one unit per UTF-8 byte of text.
    pub fn select(
        &self,
        spec: &Input,
        native_supported: bool,
        registry_revision: Option<u64>,
        counter: Option<&dyn Fn(&str) -> usize>,
    ) -> Result<Selection> {
        let (end, window) = self.validate(spec)?;
        let budget = &self.budget;
        let count = counter.unwrap_or(&str::len);
        let mut fixed = budget.overhead_tokens as usize;
        if let Some(prompt) = &spec.system_prompt {
            fixed = fixed.saturating_add(count(prompt));
        }
        for item in &spec.attachments {
            match item {
                Attachment::Text { label, text } => {
                    fixed = fixed.saturating_add(count(&format!("{label}\n{text}")))
                }
                Attachment::Image { .. } => {
                    ensure!(budget.overhead_tokens > 0, "context_missing_image_budget")
                }
            }
        }
        let mandatory = fixed.saturating_add(count(&spec.input));
        let available = window
            .remaining(mandatory as u64)
            .context("context_budget_exceeded")?;
        let (action, reason) = self.decide(
            spec,
            native_supported,
            registry_revision,
            available as usize,
        );
        let mut report = ContextReport {
            action,
            reason,
            kept_turns: end,
            omitted_turns: 0,
            summarized_turns: 0,
            history_bytes: 0,
            messages: 0,
            input_tokens: mandatory,
            reserve_tokens: budget.reserve_tokens,
            token_counter: if counter.is_some() {
                "custom"
            } else {
                "utf8-bytes"
            },
        };
        if action == Action::Resume {
            let p = self.previous.as_ref().expect("matched binding");
            report.input_tokens += p.context_tokens.unwrap_or_default() as usize;
            return Ok(Selection {
                native_session_id: Some(p.native_session_id.clone()),
                history: vec![],
                report,
            });
        }

        // Count the JSON bytes for each exchange once. Only an actual tokenizer
        // needs to rescan the whole prompt for merges at message boundaries.
        let mut history = VecDeque::new();
        let wrapper_bytes = render("", "").len();
        let mut prepend = |items: Vec<HistoryMessage>| -> Result<bool> {
            let n = items.len();
            if items
                .iter()
                .any(|item| item.content.chars().count() > CONTENT_CHARS)
            {
                return Ok(false);
            }
            let bytes = context_append(
                budget.max_history_bytes.unwrap_or(HISTORY_BYTES),
                budget.max_messages.unwrap_or(HISTORY_MESSAGES),
                report.history_bytes,
                history.len(),
                serde_json::to_vec(&items)?.len(),
                n,
            );
            if bytes == 0 {
                return Ok(false);
            }
            for item in items.into_iter().rev() {
                history.push_front(item);
            }
            let used = if let Some(tokenize) = counter {
                let encoded = serde_json::to_string(&history)?;
                fixed.saturating_add(tokenize(&render(&encoded, &spec.input)))
            } else {
                mandatory.saturating_add(bytes + wrapper_bytes)
            };
            if window.remaining(used as u64).is_some() {
                report.history_bytes = bytes;
                report.input_tokens = used;
                return Ok(true);
            }
            history.drain(..n);
            Ok(false)
        };
        let mut start = end;
        while start > 0 && prepend(self.turns[start - 1].messages())? {
            start -= 1;
        }
        // Only fill a wholly omitted prefix. Never mix an old digest with a
        // new revision, or replay a digest from beyond a fork point.
        if let Some(s) = &self.summary
            && s.history_revision == self.history_revision
            && let Some(index) = self.turns[..start]
                .iter()
                .position(|t| t.id == s.through_turn_id)
            && prepend(vec![message(
                "user",
                format!("Earlier conversation summary\n{}", s.text),
                None,
            )])?
        {
            report.summarized_turns = index + 1;
        }
        report.kept_turns = end - start;
        report.omitted_turns = start - report.summarized_turns;
        report.messages = history.len();
        Ok(Selection {
            native_session_id: None,
            history: history.into(),
            report,
        })
    }
}

#[cfg(test)]
mod tests;

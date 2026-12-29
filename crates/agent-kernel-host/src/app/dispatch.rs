use super::{ResolvedApp, Tool};
use crate::{
    hooks::{Audit, Decision, decide},
    receipts::Effect,
    store::{SqliteStore, digest, id},
    turn::Lease,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub struct Invocation<'a> {
    pub request_id: &'a str,
    pub role: Option<&'a str>,
    pub name: &'a str,
    pub arguments: Value,
}

pub(super) struct Entry {
    intent: String,
    result: Result<Value, String>,
}

impl ResolvedApp {
    // In-process read-only deduplication. Persist execution-scoped calls and
    // all writes via invoke_durable; losing this cache never retries a write.
    fn reserve(&self, key: &str, intent: &Value) -> Result<Option<Value>> {
        let intent = digest(intent)?;
        let mut replay = self.inner.replay.lock().unwrap();
        if let Some(entry) = replay.get(key) {
            ensure!(entry.intent == intent, "REQUEST_CONFLICT");
            return entry.result.clone().map(Some).map_err(anyhow::Error::msg);
        }
        ensure!(replay.len() < 4096, "TOOL_LIMIT");
        replay.insert(
            key.into(),
            Entry {
                intent,
                result: Err("EFFECT_UNKNOWN".into()),
            },
        );
        Ok(None)
    }

    fn commit(&self, key: &str, result: &Result<Value>) {
        self.inner
            .replay
            .lock()
            .unwrap()
            .get_mut(key)
            .unwrap()
            .result = result.as_ref().cloned().map_err(ToString::to_string);
    }

    pub async fn submit(&self, request_id: &str, input: &str) -> Result<String> {
        id(request_id, true)?;
        self.check(None)?;
        ensure!(
            !input.trim().is_empty() && input.len() <= 65536,
            "INVALID_INPUT"
        );
        if !self
            .definition()
            .manifest()
            .hooks
            .iter()
            .any(|h| h.event == "UserPromptSubmit")
        {
            return Ok(input.to_owned());
        }
        let key = format!("prompt:{request_id}");
        if self.reserve(&key, &json!(input))?.is_none() {
            let result = self
                .run_hooks("UserPromptSubmit", request_id, None, None, json!(input))
                .await
                .map(|_| Value::Null);
            self.commit(&key, &result);
            result?;
        }
        self.check(None)?;
        Ok(input.to_owned())
    }

    /// The durable owner has already uniquely claimed this request in SQLite.
    /// Do not accumulate a second, unbounded set of per-turn prompt records.
    pub(crate) async fn submit_claimed(&self, request_id: &str, input: &str) -> Result<String> {
        self.check(None)?;
        self.run_hooks("UserPromptSubmit", request_id, None, None, json!(input))
            .await?;
        self.check(None)?;
        Ok(input.to_owned())
    }

    /// Expand once as user content. This API cannot set the system prompt.
    pub async fn submit_template(
        &self,
        request_id: &str,
        parts: &[agent_kernel::prompt::Part],
        values: &BTreeMap<String, String>,
    ) -> Result<String> {
        agent_kernel::prompt::validate(parts)?;
        let input = agent_kernel::prompt::render(parts, Some(values))?;
        self.submit(request_id, &input).await
    }

    fn authorize(&self, role: Option<&str>, name: &str, args: &Value) -> Result<&Tool> {
        self.check(role)?;
        ensure!(
            self.definition().tools_for(role)?.iter().any(|n| n == name),
            "POLICY_DENIED role cannot call {name}"
        );
        let tool = self
            .inner
            .bindings
            .tools
            .get(name)
            .context("BINDING_MISSING")?;
        ensure!(
            args.is_object()
                && serde_json::to_vec(args)?.len() <= 65536
                && tool.input.is_valid(args),
            "INVALID_TOOL_ARGUMENTS {name}"
        );
        if let Some(policy) = &self.inner.bindings.policy {
            ensure!(policy(name, args), "POLICY_DENIED {name}");
        }
        Ok(tool)
    }

    async fn run_hooks(
        &self,
        event: &str,
        request: &str,
        role: Option<&str>,
        name: Option<&str>,
        mut args: Value,
    ) -> Result<Value> {
        let mut approval = false;
        for hook in self
            .definition()
            .manifest()
            .hooks
            .iter()
            .filter(|h| h.event == event)
        {
            self.check(role)?;
            let mut payload = json!({"event":event,"requestId":request,"role":role,"tool":name});
            payload[match event {
                "UserPromptSubmit" => "input",
                "PostToolUse" => "result",
                _ => "arguments",
            }] = args.clone();
            let decision = self.inner.bindings.hooks[&hook.handler_ref]
                .call(payload, hook.timeout_ms)
                .await
                .and_then(|reply| decide(event, reply));
            let outcome = match &decision {
                Ok(Decision::Allow) => "allow",
                Ok(Decision::Approve) => "approval_required",
                Ok(Decision::Deny) => "deny",
                Ok(Decision::Modify { .. }) => "modify",
                Ok(Decision::Review { .. }) => "review",
                Err(_) => "failed",
            };
            {
                let mut audit = self.inner.audit.lock().unwrap();
                if audit.len() >= 8192 {
                    audit.drain(..1024);
                }
                audit.push(Audit {
                    event: event.into(),
                    handler_ref: hook.handler_ref.clone(),
                    request_id: request.into(),
                    outcome: outcome.into(),
                });
            }
            match decision {
                Ok(Decision::Allow | Decision::Review { .. }) => {}
                Ok(Decision::Approve) => approval = true,
                Ok(Decision::Deny) => bail!("HOOK_DENIED {}", hook.handler_ref),
                Ok(Decision::Modify { arguments }) => {
                    self.authorize(role, name.context("HOOK_INVALID")?, &arguments)?;
                    args = arguments;
                }
                Err(_) if event == "PostToolUse" => {}
                Err(e) => bail!("HOOK_DENIED {} {e}", hook.handler_ref),
            }
        }
        ensure!(!approval, "APPROVAL_REQUIRED");
        Ok(args)
    }

    async fn execute(
        &self,
        call: &Invocation<'_>,
        effect: Option<&Effect>,
        durable: Option<(&SqliteStore, &Lease)>,
    ) -> Result<Value> {
        let args = self
            .run_hooks(
                "PreToolUse",
                call.request_id,
                call.role,
                Some(call.name),
                call.arguments.clone(),
            )
            .await?;
        // A blocking hook may outlive the lease or a grant. Recheck both
        // before any business callback, including read-only calls.
        if let Some((store, lease)) = durable {
            store.heartbeat(lease).await?;
        }
        let tool = self.authorize(call.role, call.name, &args)?;
        // A write's trusted intent and approval cannot be transferred to
        // different arguments. The caller must submit a new authorized intent.
        ensure!(
            !tool.spec.write || args == call.arguments,
            "APPROVAL_REQUIRED arguments changed"
        );
        let payload = match effect {
            Some(e) => json!({"arguments":args,"effectId":e.effect_id}),
            None => args,
        };
        let result = tool.callback.call(payload, tool.spec.timeout_ms).await;
        let result = match result {
            Err(_) if tool.spec.write => bail!("EFFECT_UNKNOWN"),
            other => other?,
        };
        if serde_json::to_vec(&result)?.len() > tool.spec.max_output_bytes
            || !tool.output.is_valid(&result)
        {
            if tool.spec.write {
                bail!("EFFECT_UNKNOWN");
            }
            bail!("INVALID_TOOL_RESULT");
        }
        Ok(result)
    }

    async fn observe(&self, call: &Invocation<'_>, result: &Result<Value>) {
        if let Ok(value) = result {
            let _ = self
                .run_hooks(
                    "PostToolUse",
                    call.request_id,
                    call.role,
                    Some(call.name),
                    value.clone(),
                )
                .await;
        }
    }

    pub async fn invoke(
        &self,
        request_id: &str,
        role: Option<&str>,
        name: &str,
        args: Value,
    ) -> Result<Value> {
        id(request_id, true)?;
        let tool = self.authorize(role, name, &args)?;
        ensure!(!tool.spec.write, "WRITE_REQUIRES_DURABLE_EFFECT");
        let key = format!("tool:{request_id}");
        if let Some(result) = self.reserve(&key, &json!([role, name, args]))? {
            return Ok(result);
        }
        let call = Invocation {
            request_id,
            role,
            name,
            arguments: args,
        };
        let result = self.execute(&call, None, None).await;
        self.commit(&key, &result);
        self.observe(&call, &result).await;
        self.check(role)?;
        result
    }

    /// Each invocation runs under an active trusted lease. The external
    /// writer must also deduplicate the supplied effectId transactionally.
    pub async fn invoke_durable(
        &self,
        store: &SqliteStore,
        lease: &Lease,
        call: Invocation<'_>,
        effect: Option<&Effect>,
    ) -> Result<Value> {
        let tool = self.authorize(call.role, call.name, &call.arguments)?;
        ensure!(tool.spec.write == effect.is_some(), "INVALID_EFFECT");
        let intent = json!([self.revision(), call.role, call.arguments]);
        let claim = if let Some(e) = effect {
            store
                .claim_effect(lease, call.request_id, call.name, &intent, e, true)
                .await?
        } else {
            store
                .claim_tool(lease, call.request_id, call.name, &intent)
                .await?
        };
        if !claim.claimed {
            self.check(call.role)?;
            return match claim.status.as_str() {
                "succeeded" => claim.result.context("MISSING_RECEIPT"),
                "pending" | "unknown" => bail!("EFFECT_UNKNOWN"),
                _ => bail!("TOOL_REJECTED"),
            };
        }
        let result = self.execute(&call, effect, Some((store, lease))).await;
        let status = match &result {
            Ok(_) => "succeeded",
            Err(e) if e.to_string() == "EFFECT_UNKNOWN" => "unknown",
            Err(_) => "denied",
        };
        store
            .settle_tool(lease, call.request_id, status, result.as_ref().ok())
            .await
            .context("EFFECT_UNKNOWN")?;
        self.observe(&call, &result).await;
        self.check(call.role)?;
        result
    }
}

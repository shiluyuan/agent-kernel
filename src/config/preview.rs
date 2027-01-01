//! Read-only admission. Only project public identifiers and decisions. Never
//! serialize Launch, ResolvedModel or an upstream error into a preview.
use super::{Config, Input, Launch};
use serde_json::{Value, json};

impl Config {
    /// Evaluate the same local checks used by prepare, without acquiring any
    /// runtime resources. The result is advisory. A start always rechecks.
    pub fn preview(&self, spec: Input) -> Value {
        let (launch, extensions) = match self.admit(spec) {
            Ok(plan) => plan,
            Err(error) => return json!({"valid":false,"reason":reason(&error.to_string())}),
        };
        let model = launch.model.as_ref();
        // A wire model is arbitrary host input, even when supplied in modelRef.
        // Only names from configured, authorized catalogs are public.
        let model_ref = model
            .map(|m| &m.requested)
            .filter(|name| self.model_profiles.contains_key(*name) && public_id(name));
        let provider_ref = model
            .and_then(|m| m.gateway.as_ref())
            .filter(|name| self.model_gateways.contains_key(*name) && public_id(name));
        let mut skills = launch.spec.skills.clone();
        let mut routes = Vec::with_capacity(extensions.routes.len());
        for (id, route) in &extensions.routes {
            if *route == "instructions" {
                skills.push(id.clone());
            }
            routes.push(json!({"id":id,"route":route}));
        }
        let tools = launch
            .spec
            .tools
            .iter()
            .map(|binding| {
                let timeout = if binding.transport == "callback"
                    || extensions.relay.contains(&binding.name)
                {
                    launch.policy.callback_timeout_ms(&binding.name)
                } else {
                    None // Native MCP calls do not traverse the Kernel callback.
                };
                json!({"name":binding.name,"transport":binding.transport,"timeoutMs":timeout})
            })
            .collect::<Vec<_>>();
        launch.with_context_report(json!({
            "valid":true,
            "backend":launch.spec.backend,
            "harnessId":launch.spec.backend,
            "transportId":crate::harness::transport_id(&launch.spec.backend).ok(),
            "capabilities":launch.features,
            "modelRef":model_ref,
            "providerRef":provider_ref,
            "providerId":model.and_then(|m| m.provider.as_deref()),
            "reasoningEffort":launch.spec.reasoning_effort,
            "extensions":routes,
            "extensionRevision":extensions.revision,
            "tools":tools,
            "skills":skills,
        }))
    }
}

fn public_id(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 512
        && name
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'.' | b'-' | b'_' | b':' | b'@'))
}

impl Launch {
    pub(crate) fn with_context_report(&self, mut result: Value) -> Value {
        if let Some(report) = &self.context_report {
            result["contextReport"] = json!(report);
        }
        result
    }
}

// Keep the reason vocabulary independent of platform diagnostics. In
// particular, serde errors may contain registry contents and provider errors
// may include the exact value supplied by the user.
fn reason(message: &str) -> &str {
    match message {
        "unknown policyRef"
        | "unknown workspaceRef"
        | "policy denies backend/workspace"
        | "policy denies workspace"
        | "bridge agent not permitted"
        | "ACP agent not permitted" => "policy_denied",
        "backend command must be an installed executable at an absolute path"
        | "backend not configured"
        | "unsupported backend in this build"
        | "ACP agent not configured"
        | "bridge agent not configured"
        | "bridge-v1 requires agentRef" => "backend_unavailable",
        "credentialRef not permitted"
        | "model gateway credentialRef not permitted"
        | "unknown credentialRef" => "credential_denied",
        "model profile not permitted" | "model gateway not permitted" => "model_denied",
        "unsupported reasoningEffort"
        | "reasoningEffort requires a model"
        | "reasoningEffort is not supported by model profile" => "reasoning_effort_unsupported",
        "model gateway protocol is incompatible with the selected harness"
        | "unsupported model gateway protocol"
        | "v2 model selection unsupported"
        | "unknown model gateway" => "model_unavailable",
        s if s.starts_with("unknown model gateway: ") => "model_unavailable",
        "unsupported required capability"
        | "system prompt unsupported"
        | "image input unsupported"
        | "native resume unsupported"
        | "session mode unsupported"
        | "skills unsupported"
        | "structured attachments unsupported by ACP v2 adapter" => "unsupported_capability",
        "choose native resume or supplied history" => "history_resume_conflict",
        "host history exceeds 256 KiB" => "history_too_large",
        "registry not configured" => "registry_unavailable",
        "unknown extension" => "unknown_extension",
        "tool denied by policy" | "tool not permitted" => "tool_denied",
        "tool requires approval capability" => "approval_required",
        "duplicate tool" => "duplicate_tool",
        "tool transport unsupported" | "tool transport mismatch" => "tool_transport_mismatch",
        "missing MCP server"
        | "Codex SSE transport unsupported"
        | "MCP SSE transport unsupported"
        | "unknown MCP transport"
        | "ACP requires the complete authorized server tool set"
        | "ACP MCP requires a trusted exportedTools manifest" => "mcp_unavailable",
        "skill not permitted" => "skill_denied",
        "revision_conflict"
        | "extension_disabled"
        | "required_tool_not_selected"
        | "unsupported_by_engine_or_policy"
        | "skill_requires_native_files"
        | "invalid_skill_instructions"
        | "skill_file_unavailable"
        | "prompt_not_selected"
        | "unexpected_prompt_values"
        | "prompt_parameters_mismatch"
        | "empty_prompt_parameter"
        | "rendered_prompt_limit"
        | "combined_prompt_limit"
        | "context_conflicting_source"
        | "context_invalid_binding"
        | "context_scope_mismatch"
        | "context_invalid_budget"
        | "context_turn_limit"
        | "context_invalid_turn"
        | "context_invalid_tool_pair"
        | "context_invalid_summary"
        | "context_unknown_fork"
        | "context_missing_image_budget"
        | "context_budget_exceeded" => message,
        _ => "admission_failed",
    }
}

#[cfg(test)]
mod tests;

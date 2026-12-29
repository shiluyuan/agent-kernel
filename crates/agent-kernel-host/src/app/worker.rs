//! Materialize a fresh v1 execution from authenticated Host bindings only.
use super::ResolvedApp;
use crate::turn::Lease;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};

impl ResolvedApp {
    /// A candidate for Worker preview. The caller must narrow capabilities
    /// using the actual preview and recheck the current grant at dispatch.
    pub fn worker_spec(
        &self,
        lease: &Lease,
        role: Option<&str>,
        input: &str,
        native: Option<&str>,
    ) -> Result<Value> {
        let profile = self.profile(role)?;
        let def = self.definition();
        let mut spec = def.materialize(&profile.worker_fields()?, self.mcp_tools(), role, input)?;
        for (field, value) in [
            ("sessionId", &lease.session_id),
            ("runId", &lease.run_id),
            ("executionId", &lease.execution_id),
            ("epoch", &lease.epoch),
        ] {
            spec[field] = json!(value);
        }
        let report = self.report(role)?;
        let mut required = report.worker_requirements()?;
        if let Some(native) = native {
            spec["nativeSessionId"] = json!(native);
            if !required.iter().any(|s| s == "native-resume") {
                required.push("native-resume".into());
            }
        }
        spec["requiredCapabilities"] = json!(required);
        // Managed MCP adapters are single-function bindings. Never pass the
        // whole upstream server to an engine or allow it to bypass PreToolUse.
        let tools = spec["tools"].as_array_mut().context("invalid tools")?;
        for tool in tools.iter_mut() {
            tool["transport"] = json!("callback");
        }
        if role.is_none()
            && let Some(d) = &def.manifest().delegation
        {
            ensure!(
                d.mode == "managed" && d.limits.budget_mode == "admission",
                "UNSUPPORTED_DELEGATION"
            );
            for name in ["delegate", "wait"] {
                ensure!(!tools.iter().any(|t| t["name"] == name), "RESERVED_TOOL");
                tools.push(json!({"name":name,"transport":"callback"}))
            }
        }
        Ok(spec)
    }

    pub(crate) fn requirements(&self, role: Option<&str>) -> Result<Vec<String>> {
        self.inner.bindings.requirements(role)
    }
}

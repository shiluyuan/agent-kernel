use super::{HOST_SERVER, Input, Policy, Resolution, can_relay};
use anyhow::{Context, Result, ensure};

impl Resolution {
    /// Apply the same relay checks to static host callbacks and registry
    /// tools. Only mutate this admission's private copy of the deployment.
    pub(crate) fn plan_relay(
        &mut self,
        spec: &mut Input,
        policy: &mut Policy,
        features: &[String],
    ) -> Result<()> {
        let required = |name: &str| spec.required_capabilities.iter().any(|s| s == name);
        if required("mcp")
            && (spec.backend != "claude" || required("approval"))
            && !features.iter().any(|f| f == "callback-tools")
            && can_relay(&spec.backend, features, policy)
        {
            for binding in &mut spec.tools {
                if binding.transport != "callback" {
                    continue;
                }
                let tool = policy
                    .tools
                    .get_mut(&binding.name)
                    .context("tool not permitted")?;
                ensure!(tool.mcp_server.is_none(), "tool transport mismatch");
                tool.mcp_server = Some(HOST_SERVER.into());
                binding.transport = "mcp".into();
                self.relay.push(binding.name.clone());
            }
        }
        if !self.relay.is_empty() {
            ensure!(
                !policy.mcp_servers.contains_key(HOST_SERVER),
                "tool transport mismatch"
            );
            policy.mcp_servers.insert(
                HOST_SERVER.into(),
                crate::relay::Endpoint::planned_descriptor(&self.relay)?,
            );
        }
        Ok(())
    }
}

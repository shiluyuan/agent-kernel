//! Host admission is advisory. Run it again just before a queued turn,
//! business input or tool call, with the current trusted profile and prior report.
use crate::profile::Profile;
use agent_kernel::protocol::{DRIVERS, driver};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Route {
    Native,
    HostMcp,
    Managed,
    InstructionsOnly,
    Observed,
    Terminal,
    Unavailable,
    None,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Proof {
    Yes,
    No,
    Unknown,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Copy, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Need {
    Required,
    Preferred,
}

/// Declaration order is also failure precedence (highest wins).
#[derive(Debug, Clone, Copy, Eq, PartialEq, Ord, PartialOrd, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Decision {
    Ok,
    Degraded,
    ProbeRequired,
    UnsupportedCapability,
    PolicyDenied,
    RevisionChanged,
}

impl Decision {
    fn permits(self) -> bool {
        matches!(self, Self::Ok | Self::Degraded)
    }
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Evidence {
    pub route: Route,
    pub proof: Proof,
    pub policy: Policy,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Item {
    pub feature: String,
    pub need: Need,
    #[serde(flatten)]
    pub evidence: Evidence,
    pub decision: Decision,
    pub selected_route: Route,
    pub reason: &'static str,
    pub remediation: &'static str,
    pub can_send_business_input: bool,
}

pub(crate) fn known(feature: &str) -> bool {
    DRIVERS.iter().any(|d| d.native.contains(&feature))
        || matches!(
            feature,
            "instructions-skill" | "controlled-delegation" | "native-delegation" | "hard-budget"
        )
}

pub(crate) fn supported(backend: &str, feature: &str, route: Route) -> bool {
    let Some(d) = driver(backend) else {
        return false;
    };
    match route {
        Route::Native => d.native.contains(&feature),
        Route::HostMcp => feature == "callback-tools" && d.adapters.contains(&"host-mcp"),
        Route::InstructionsOnly => {
            // A reviewed single-file skill can be delivered in the Host's
            // user-content section on Codex without asserting native skills.
            feature == "instructions-skill"
                && (backend == "codex" || d.adapters.contains(&"instructions"))
        }
        Route::Managed => matches!(feature, "controlled-delegation" | "hard-budget"),
        // Visibility is not evidence of control, and PTY text cannot prove approval.
        Route::Observed | Route::Terminal | Route::Unavailable | Route::None => false,
    }
}

/// Pure, single-feature diagnostic. Only preflight() binds these decisions to
/// a deployment and checks the complete set of current input dependencies.
pub fn decide(
    backend: &str,
    feature: &str,
    need: Need,
    evidence: Evidence,
    revision_changed: bool,
) -> Item {
    let (mut decision, reason, remediation) = if revision_changed {
        (
            Decision::RevisionChanged,
            "revision_changed",
            "refresh_profile_and_repeat_preflight",
        )
    } else if evidence.policy == Policy::Deny {
        (
            Decision::PolicyDenied,
            "policy_denied",
            "request_authorization",
        )
    } else if !supported(backend, feature, evidence.route) {
        (
            Decision::UnsupportedCapability,
            "no_compatible_route",
            "configure_a_compatible_driver_or_transport",
        )
    } else {
        match evidence.proof {
            Proof::No => (
                Decision::UnsupportedCapability,
                "negotiated_unsupported",
                "select_a_supported_configuration",
            ),
            Proof::Unknown => (
                Decision::ProbeRequired,
                "missing_evidence",
                "probe_or_handshake_before_input",
            ),
            Proof::Yes => (Decision::Ok, "verified", "none"),
        }
    };
    if need == Need::Preferred && !revision_changed && decision != Decision::Ok {
        decision = Decision::Degraded;
    }
    Item {
        feature: feature.into(),
        need,
        evidence,
        decision,
        selected_route: if decision == Decision::Ok {
            evidence.route
        } else {
            Route::None
        },
        reason,
        remediation,
        can_send_business_input: decision.permits(),
    }
}

#[derive(Debug, Clone, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Revisions {
    pub definition: String,
    pub profile: String,
    pub binding: String,
    pub extension: String,
    pub driver: String,
    pub probe: String,
    pub policy: String,
    pub credential: String,
    /// Also fences aliases, effective grants, model route, identity domain,
    /// workspace and actual requirements even if a named revision was reused.
    pub fingerprint: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilityReport {
    pub profile_ref: String,
    pub backend: String,
    pub revisions: Revisions,
    pub items: Vec<Item>,
    pub decision: Decision,
    pub can_send_business_input: bool,
}

impl CapabilityReport {
    pub fn ensure_ready(&self) -> Result<()> {
        if let Some(item) = self
            .items
            .iter()
            .find(|item| item.decision == self.decision && !item.can_send_business_input)
        {
            anyhow::bail!(
                "{}: {} ({})",
                serde_json::to_value(self.decision)?.as_str().unwrap(),
                item.feature,
                item.remediation
            );
        }
        ensure!(
            self.can_send_business_input && self.decision.permits(),
            "revision_changed"
        );
        Ok(())
    }

    /// Only the wire-level dependencies of selected routes belong in v1.
    /// Managed and instruction-only features stay in the Host plan.
    pub fn worker_requirements(&self) -> Result<Vec<String>> {
        self.ensure_ready()?;
        let mut required = BTreeSet::new();
        for item in self.items.iter().filter(|item| item.need == Need::Required) {
            match item.selected_route {
                Route::Native => {
                    required.insert(item.feature.clone());
                }
                Route::HostMcp => {
                    required.insert("mcp".into());
                    if self.backend == "claude" {
                        required.insert("approval".into());
                    }
                }
                _ => {}
            }
        }
        Ok(required.into_iter().collect())
    }
}

pub fn preflight(
    profile: &Profile,
    definition_revision: &str,
    requires: &[String],
    prefers: &[String],
    implicit: &[String],
    prior: Option<&CapabilityReport>,
) -> Result<CapabilityReport> {
    profile.validate()?;
    ensure!(
        !definition_revision.trim().is_empty() && definition_revision.len() <= 512,
        "missing definition revision"
    );
    let mut hard: BTreeSet<_> = requires.iter().map(String::as_str).collect();
    let mut soft: BTreeSet<_> = prefers.iter().map(String::as_str).collect();
    ensure!(
        hard.len() == requires.len() && soft.len() == prefers.len(),
        "duplicate capability"
    );
    ensure!(hard.is_disjoint(&soft), "requires and prefers overlap");
    hard.extend(implicit.iter().map(String::as_str));
    // The adapter grant cannot override a denied transport or approval.
    if hard.contains("callback-tools") && profile.evidence("callback-tools").route == Route::HostMcp
    {
        hard.insert("mcp");
        if profile.backend == "claude" {
            hard.insert("approval");
        }
    }
    soft.retain(|f| !hard.contains(f));
    ensure!(
        hard.iter().chain(&soft).all(|f| known(f)),
        "unknown capability"
    );
    let revisions = Revisions {
        definition: definition_revision.into(),
        profile: profile.revision.clone(),
        binding: profile.binding_revision.clone(),
        extension: profile.extension_revision.clone(),
        driver: profile.driver_revision.clone(),
        probe: profile.probe_revision.clone(),
        policy: profile.policy_revision.clone(),
        credential: profile.credential_revision.clone(),
        fingerprint: format!(
            "{:x}",
            Sha256::digest(serde_json::to_vec(&(profile.snapshot(), &hard, &soft))?)
        ),
    };
    let changed = !profile.current() || prior.is_some_and(|r| r.revisions != revisions);
    let mut decision = if changed {
        Decision::RevisionChanged
    } else {
        Decision::Ok
    };
    let mut items = Vec::new();
    for (features, need) in [(hard, Need::Required), (soft, Need::Preferred)] {
        for f in features {
            let item = decide(&profile.backend, f, need, profile.evidence(f), changed);
            decision = decision.max(item.decision);
            items.push(item);
        }
    }
    Ok(CapabilityReport {
        profile_ref: profile.id.clone(),
        backend: profile.backend.clone(),
        revisions,
        items,
        decision,
        can_send_business_input: decision.permits(),
    })
}

/// Compare explicitly supplied alternatives only, before dispatch. The first
/// profile is the requested one. Policy denial cannot trigger a fallback.
pub fn select<'a>(
    candidates: &[&'a Profile],
    definition_revision: &str,
    requires: &[String],
    prefers: &[String],
    implicit: &[String],
) -> Result<(&'a Profile, CapabilityReport)> {
    let Some(first) = candidates.first() else {
        anyhow::bail!("no authorized profile")
    };
    let mut best = None;
    let mut best_hits = 0;
    for profile in candidates {
        ensure!(
            profile.identity_domain == first.identity_domain
                && profile.workspace_ref == first.workspace_ref,
            "profile crosses identity or workspace boundary"
        );
        let report = preflight(
            profile,
            definition_revision,
            requires,
            prefers,
            implicit,
            None,
        )?;
        if report.decision == Decision::PolicyDenied {
            report.ensure_ready()?;
        }
        if !report.can_send_business_input {
            continue;
        }
        let hits = report
            .items
            .iter()
            .filter(|i| i.need == Need::Preferred && i.decision == Decision::Ok)
            .count();
        if best.is_none() || hits > best_hits {
            best = Some((*profile, report));
            best_hits = hits;
        }
    }
    best.ok_or_else(|| anyhow::anyhow!("no compatible profile"))
}

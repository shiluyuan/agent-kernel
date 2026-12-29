//! The native Host and JS adapters use the same v1 field and default rules.
//! Resource authorization still requires fresh, trusted deployment grants.
use agent_kernel::{
    decisions::assembly,
    policy::inventory::{self, Access, Availability},
    protocol::DRIVERS,
};
use anyhow::{Result, bail};
use serde_json::Value;
use std::sync::LazyLock;

static BACKENDS: LazyLock<Vec<String>> =
    LazyLock::new(|| DRIVERS.iter().map(|d| d.backend.to_owned()).collect());

pub fn normalize_agent_bundle(input: &Value) -> Result<Value> {
    assembly::normalize_bundle(input, &BACKENDS)
}

pub fn hash_agent_bundle(bundle: &Value) -> Result<String> {
    crate::store::digest(&normalize_agent_bundle(bundle)?)
}

pub fn export_agent_bundle(bundle: &Value, pretty: bool) -> Result<String> {
    assembly::export_bundle(bundle, &BACKENDS, pretty)
}

/// Re-evaluate immediately before use. A previous preview confers no grant.
pub fn authorize_resources(bundle: &Value, grants: &Value) -> Result<()> {
    let bundle = normalize_agent_bundle(bundle)?;
    let grants = assembly::normalize_grants(grants)?;
    let access = |r: &Value| {
        if r["access"] == "read_write" {
            Access::ReadWrite
        } else {
            Access::ReadOnly
        }
    };
    for r in bundle["resources"].as_array().unwrap() {
        let grant = grants
            .as_array()
            .unwrap()
            .iter()
            .find(|g| g["kind"] == r["kind"] && g["ref"] == r["ref"]);
        let matches =
            r.get("revision").is_none() || grant.is_some_and(|g| g["revision"] == r["revision"]);
        let reason = match inventory::check(access(r), grant.map(access), matches) {
            Availability::Available => continue,
            Availability::Missing => "unavailable",
            Availability::RevisionMismatch => "revision_mismatch",
            Availability::ReadOnly => "read_only",
        };
        bail!(
            "resource_{reason}:{}:{}",
            r["kind"].as_str().unwrap(),
            r["ref"].as_str().unwrap()
        );
    }
    Ok(())
}

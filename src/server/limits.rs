//! Scheduler limits shared by embedded callers, CLI and generated SDKs.
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_workers: usize,
    /// Cap retained idle engines independently of burst concurrency. None uses max_workers.
    pub max_idle_workers: Option<usize>,
    pub max_active: usize,
    pub max_pending: usize,
    pub max_per_runtime: usize,
    pub max_uses: usize,
    pub idle_ms: u64,
    pub wait_ms: u64,
    /// Zero disables the optional, soft resident-memory budget for idle engines.
    pub idle_rss_mib: u64,
    /// Disable cross-session sharing even for Codex and DSH.
    pub session_only: bool,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_workers: 8,
            max_idle_workers: None,
            max_active: 8,
            max_pending: 64,
            max_per_runtime: 4,
            max_uses: 256,
            idle_ms: 60_000,
            wait_ms: 15_000,
            idle_rss_mib: 0,
            session_only: false,
        }
    }
}

// The actual defaults live in Limits::default. Only maxIdleWorkers has a
// dependent bound and an absent value, which means "follow maxWorkers".
struct Rule {
    name: &'static str,
    flag: &'static str,
    min: u64,
    max: u64,
    read: fn(&Limits) -> Option<u64>,
    assign: fn(&mut Limits, &str) -> Result<()>,
}

macro_rules! limit {
    ($field:ident, $name:literal, $flag:literal, $min:expr, $max:expr) => {
        Rule {
            name: $name,
            flag: $flag,
            min: $min,
            max: $max,
            read: |limits| Some(limits.$field as u64),
            assign: |limits, raw| {
                limits.$field = raw.parse()?;
                Ok(())
            },
        }
    };
}

const MAX_WORKERS: u64 = 256;
const RULES: &[Rule] = &[
    limit!(max_workers, "maxWorkers", "--max-workers", 1, MAX_WORKERS),
    Rule {
        name: "maxIdleWorkers",
        flag: "--max-idle-workers",
        min: 0,
        max: MAX_WORKERS,
        read: |limits| limits.max_idle_workers.map(|n| n as u64),
        assign: |limits, raw| {
            limits.max_idle_workers = Some(raw.parse()?);
            Ok(())
        },
    },
    limit!(max_active, "maxActive", "--max-active", 1, 1024),
    limit!(max_pending, "maxPending", "--max-pending", 0, 4096),
    limit!(max_per_runtime, "maxPerRuntime", "--capacity", 1, 32),
    limit!(max_uses, "maxUses", "--max-uses", 1, 4096),
    limit!(idle_ms, "idleMs", "--idle-ms", 1, 86_400_000),
    limit!(wait_ms, "waitMs", "--wait-ms", 1, 3_600_000),
    limit!(idle_rss_mib, "idleRssMiB", "--idle-rss-mib", 0, 1_048_576),
];

impl Limits {
    pub fn numeric_flags() -> impl Iterator<Item = &'static str> {
        RULES.iter().map(|r| r.flag)
    }

    /// Parse one CLI option. Validate the final set after parsing all flags
    /// so dependent limits work regardless of argument order.
    pub fn set_numeric(&mut self, flag: &str, raw: &str) -> Result<()> {
        let Some(rule) = RULES.iter().find(|r| r.flag == flag) else {
            bail!("unknown server option: {flag}");
        };
        (rule.assign)(self, raw)
    }

    pub fn validate(&self) -> Result<()> {
        ensure!(
            RULES
                .iter()
                .all(|rule| (rule.read)(self).is_none_or(|n| (rule.min..=rule.max).contains(&n)))
                && self.max_idle_workers.is_none_or(|n| n <= self.max_workers),
            "invalid server limits"
        );
        Ok(())
    }
}

pub(crate) fn limit_manifest() -> Value {
    let defaults = Limits::default();
    RULES
        .iter()
        .map(|rule| {
            (
                rule.name.to_owned(),
                json!({
                    "flag":rule.flag, "default":(rule.read)(&defaults),
                    "min":rule.min, "max":rule.max,
                }),
            )
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numeric_manifest_matches_cli_and_embedded_checks() {
        let manifest = limit_manifest();
        assert_eq!(manifest.as_object().unwrap().len(), RULES.len());
        assert_eq!(
            Limits::numeric_flags()
                .collect::<std::collections::HashSet<_>>()
                .len(),
            RULES.len()
        );
        Limits::default().validate().unwrap();
        for rule in RULES {
            let mut limits = Limits {
                max_workers: MAX_WORKERS as usize,
                ..Limits::default()
            };
            for allowed in [rule.min, rule.max] {
                limits.set_numeric(rule.flag, &allowed.to_string()).unwrap();
                assert_eq!((rule.read)(&limits), Some(allowed));
                limits.validate().unwrap();
            }
            limits
                .set_numeric(rule.flag, &(rule.max + 1).to_string())
                .unwrap();
            assert!(limits.validate().is_err());
            assert!(limits.set_numeric(rule.flag, "-1").is_err());
        }
    }
}

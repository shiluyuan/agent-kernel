//! Process-shared state on a trusted local filesystem. Readers see one complete revision.
use crate::config::Policy;
use crate::extensions::{Definition, Mutation};
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    fs::{File, OpenOptions},
    io::{ErrorKind, Write},
    os::{fd::AsRawFd, unix::fs::OpenOptionsExt},
    path::Path,
};

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Scope {
    pub revision: u64,
    #[serde(default)]
    stops: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bot_defaults: BTreeMap<String, Vec<String>>,
    pub entries: BTreeMap<String, Entry>,
}
impl Scope {
    pub fn defaults(&self, bot: &str) -> &[String] {
        self.bot_defaults
            .get(bot)
            .map(Vec::as_slice)
            .unwrap_or_default()
    }
}
#[derive(Clone, Deserialize, Serialize)]
pub struct Entry {
    pub enabled: bool,
    pub definition: Definition,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Store {
    version: u8,
    scopes: BTreeMap<String, Scope>,
}

fn load(path: &Path) -> Result<Store> {
    match File::open(path) {
        Ok(f) => {
            ensure!(
                f.metadata()?.len() <= 16 * 1024 * 1024,
                "registry size limit"
            );
            let s: Store = serde_json::from_reader(f)?;
            ensure!(s.version == 1, "unsupported registry version");
            Ok(s)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Store {
            version: 1,
            scopes: BTreeMap::new(),
        }),
        Err(e) => Err(e.into()),
    }
}
fn key(policy: &str, workspace: &str) -> String {
    serde_json::to_string(&(policy, workspace)).expect("string tuple")
}
pub fn read(path: &Path, policy: &str, workspace: &str) -> Result<Scope> {
    Ok(load(path)?
        .scopes
        .remove(&key(policy, workspace))
        .unwrap_or_default())
}
fn private_file(path: &Path, exclusive: bool) -> std::io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create(true)
        .create_new(exclusive)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(path)
}
pub fn apply(
    policy: &Policy,
    policy_ref: &str,
    workspace: &str,
    expected: u64,
    change: Mutation,
) -> Result<u64> {
    let path = policy
        .extension_registry
        .as_deref()
        .context("registry not configured")?;
    let parent = path.parent().context("invalid registry path")?;
    let name = path
        .file_name()
        .context("invalid registry path")?
        .to_str()
        .context("invalid registry name")?;
    let lock = private_file(&parent.join(format!(".{name}.lock")), false)?;
    // flock is released by close, including on worker termination.
    if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        let e = std::io::Error::last_os_error();
        if e.kind() == ErrorKind::WouldBlock {
            bail!("registry_busy")
        }
        return Err(e.into());
    }
    let mut store = load(path)?;
    let scope = store.scopes.entry(key(policy_ref, workspace)).or_default();
    ensure!(scope.revision == expected, "revision_conflict");
    match change {
        Mutation::Put { definition } => {
            definition.validate(policy)?;
            let id = definition.id().to_owned();
            if scope
                .entries
                .get(&id)
                .is_some_and(|e| e.definition == definition)
            {
                return Ok(expected);
            }
            for (other, e) in &scope.entries {
                if other != &id {
                    definition.check_overlap(&e.definition)?;
                }
            }
            ensure!(
                scope.entries.contains_key(&id) || scope.entries.len() < 256,
                "extension limit"
            );
            scope.entries.insert(
                id,
                Entry {
                    enabled: false,
                    definition,
                },
            );
        }
        Mutation::SetEnabled {
            id,
            enabled,
            stop_active,
        } => {
            ensure!(
                !stop_active || !enabled,
                "stopActive requires disabling the extension"
            );
            let entry = scope.entries.get_mut(&id).context("unknown extension")?;
            let new_stop = stop_active && scope.stops.get(&id) != Some(&expected);
            if entry.enabled == enabled && !new_stop {
                return Ok(expected);
            }
            if enabled {
                entry.definition.validate(policy)?;
            }
            entry.enabled = enabled;
            if new_stop {
                scope.stops.insert(id, expected + 1);
            }
        }
        Mutation::SetBotDefaults {
            bot_ref,
            extensions,
        } => {
            if scope.defaults(&bot_ref) == extensions {
                return Ok(expected);
            }
            if extensions.is_empty() {
                scope.bot_defaults.remove(&bot_ref);
            } else {
                for id in &extensions {
                    if scope.defaults(&bot_ref).contains(id) {
                        continue;
                    }
                    let entry = scope.entries.get(id).context("unknown extension")?;
                    ensure!(entry.enabled, "extension_disabled");
                }
                scope.bot_defaults.insert(bot_ref, extensions);
            }
        }
        Mutation::Remove { id } => {
            scope.entries.remove(&id).context("unknown extension")?;
        }
    }
    let revision = expected + 1;
    ensure!(revision <= 9_007_199_254_740_991, "revision exhausted");
    scope.revision = revision;
    let bytes = serde_json::to_vec(&store)?;
    ensure!(bytes.len() <= 16 * 1024 * 1024, "registry size limit");
    let tmp = parent.join(format!(".{name}.pending"));
    // Under the exclusive lock, discard an unpublished leftover from a crashed writer.
    match std::fs::remove_file(&tmp) {
        Ok(()) => {}
        Err(e) if e.kind() == ErrorKind::NotFound => {}
        Err(e) => return Err(e.into()),
    }
    let mut file = private_file(&tmp, true)?;
    file.write_all(&bytes)?;
    file.sync_all()?;
    std::fs::rename(tmp, path)?;
    File::open(parent)?.sync_all()?;
    Ok(revision)
}

/// Observe a durable revocation even when an extension was re-enabled before the next poll.
pub async fn wait_for_stop(launch: &crate::config::Launch) -> Result<()> {
    use std::os::unix::fs::MetadataExt;
    let Some(started) = launch.registry_revision else {
        return std::future::pending().await;
    };
    let path = launch
        .policy
        .extension_registry
        .as_ref()
        .context("registry missing")?;
    let mut prior = None;
    loop {
        let meta = std::fs::metadata(path)?;
        let stamp = (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec());
        if prior != Some(stamp) {
            let path = path.clone();
            let (p, w) = (
                launch.spec.policy_ref.clone(),
                launch.spec.workspace_ref.clone(),
            );
            let scope = tokio::task::spawn_blocking(move || read(&path, &p, &w)).await??;
            ensure!(scope.revision >= started, "registry revision regressed");
            if launch
                .spec
                .extensions
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|id| scope.stops.get(id).is_some_and(|r| *r > started))
            {
                return Ok(());
            }
            prior = Some(stamp);
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    }
}

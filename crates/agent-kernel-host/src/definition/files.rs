//! Read from pinned directories, one component at a time. No traversal of
//! unrelated project files and no canonicalize-then-reopen race on symlinks.
use super::{FILE_BYTES, Manifest};
use anyhow::{Context, Result, ensure};
use rustix::fs::{Dir, Mode, OFlags, open, openat};
#[cfg(unix)]
use std::os::unix::fs::MetadataExt;
use std::{collections::BTreeMap, fs::File, io::Read, path::Path};

fn flags() -> OFlags {
    OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::CLOEXEC | OFlags::NONBLOCK
}

fn directory(parent: &File, name: &str) -> Result<File> {
    Ok(
        openat(parent, name, flags() | OFlags::DIRECTORY, Mode::empty())
            .with_context(|| format!("INVALID_DEFINITION missing or unsafe directory {name}"))?
            .into(),
    )
}

fn read(parent: &File, name: &str, relative: &str) -> Result<String> {
    let file = File::from(
        openat(parent, name, flags(), Mode::empty())
            .with_context(|| format!("INVALID_DEFINITION missing or unsafe {relative}"))?,
    );
    ensure!(
        file.metadata()?.is_file(),
        "INVALID_DEFINITION {relative} must be a regular file"
    );
    #[cfg(unix)]
    ensure!(
        file.metadata()?.nlink() == 1,
        "INVALID_DEFINITION {relative} must not be hard linked"
    );
    let mut content = String::new();
    file.take(FILE_BYTES as u64 + 1)
        .read_to_string(&mut content)
        .with_context(|| format!("INVALID_DEFINITION {relative} expected UTF-8"))?;
    ensure!(
        content.len() <= FILE_BYTES,
        "INVALID_DEFINITION {relative} too large"
    );
    Ok(content)
}

fn single_file(dir: &File, name: &str, relative: &str) -> Result<String> {
    for entry in Dir::read_from(dir)? {
        let entry = entry?;
        let bytes = entry.file_name().to_bytes();
        ensure!(
            bytes == b"." || bytes == b".." || bytes == name.as_bytes(),
            "INVALID_DEFINITION {relative} must be the only file in this directory"
        );
    }
    read(dir, name, relative)
}

pub(super) fn load(path: &Path) -> Result<(Manifest, BTreeMap<String, String>)> {
    let root = File::from(
        open(path, flags() | OFlags::DIRECTORY, Mode::empty())
            .context("INVALID_DEFINITION unsafe application root")?,
    );
    let m = Manifest::parse(&read(&root, "agent.yaml", "agent.yaml")?)?;
    let mut files = BTreeMap::from([("AGENTS.md".into(), read(&root, "AGENTS.md", "AGENTS.md")?)]);
    if let Some(d) = &m.delegation {
        let agents = directory(&root, "agents")?;
        for child in &d.children {
            let folder = directory(&agents, &child.id)?;
            let file = format!("agents/{}/AGENTS.md", child.id);
            let content = single_file(&folder, "AGENTS.md", &file)?;
            files.insert(file, content);
        }
    }
    for skill in &m.skills {
        // Native packages are mounted only by a trusted, versioned registry.
        // The app cannot nominate its own executable or resource directory.
        if skill.delivery == "instructions-only" {
            let folder = directory(&directory(&root, "skills")?, &skill.id)?;
            let file = format!("skills/{}/SKILL.md", skill.id);
            let content = single_file(&folder, "SKILL.md", &file)?;
            files.insert(file, content);
        }
    }
    Ok((m, files))
}

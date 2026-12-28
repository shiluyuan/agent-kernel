//! Persist a trusted stream of v1 runtime.event params, one JSON value per line.
//! First line is the authenticated Binding from the host, never from a tool.
//! Reopening prints the recovered cursor before accepting any more events.
use agent_kernel::recovery::{Binding, FileStore};
use anyhow::{Context, Result, ensure};
use std::{
    env,
    io::{self, BufRead, Read, Write},
    path::Path,
};

fn main() -> Result<()> {
    let path = env::args_os()
        .nth(1)
        .context("expected a private journal path")?;
    let mut input = io::stdin().lock();
    let mut output = io::stdout().lock();
    let mut line = Vec::new();
    let mut log = None;
    loop {
        line.clear();
        let n = input
            .by_ref()
            .take(2 * 1024 * 1024 + 2)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            break;
        }
        ensure!(
            n <= 2 * 1024 * 1024 + 1 && line.ends_with(b"\n"),
            "invalid frame"
        );
        let active = match log {
            Some(ref mut current) => {
                let current: &mut agent_kernel::recovery::RunLog<FileStore> = current;
                current.commit(&serde_json::from_slice(&line)?)?;
                current
            }
            None => {
                let binding: Binding = serde_json::from_slice(&line)?;
                log.insert(FileStore::open(Path::new(&path), binding)?)
            }
        };
        let state = active.checkpoint();
        writeln!(
            output,
            "{}",
            serde_json::json!({"through":state.through.to_string(),"phase":state.phase})
        )?;
        output.flush()?;
    }
    ensure!(log.is_some(), "expected binding");
    Ok(())
}

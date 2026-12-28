use super::{Binding, EventStore, RunLog};
use crate::wire::FRAME_LIMIT;
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    fs::{File, OpenOptions},
    io::{BufRead, BufReader, Read, Seek, SeekFrom, Write},
    os::unix::{
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawFd,
    },
    path::Path,
};

/// Opt-in, synchronous single-writer JSON Lines store for a trusted local
/// directory. Keep it outside the harness workspace. Full events may be
/// sensitive. The in-memory index stores only one byte offset per event.
pub struct FileStore {
    file: File,
    offsets: Vec<u64>,
    poisoned: bool,
}

impl FileStore {
    pub fn open(path: &Path, source: Binding) -> Result<RunLog<Self>> {
        ensure!(
            [
                &source.session_id,
                &source.run_id,
                &source.execution_id,
                &source.epoch
            ]
            .iter()
            .all(|v| !v.trim().is_empty() && v.chars().count() <= 512),
            "invalid journal binding"
        );
        let mut file = OpenOptions::new()
            .read(true)
            .append(true)
            .create(true)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)?;
        let meta = file.metadata()?;
        ensure!(
            meta.is_file() && meta.nlink() == 1 && meta.mode() & 0o077 == 0,
            "private regular journal required"
        );
        // SAFETY: this descriptor remains open and owned until the store drops.
        ensure!(
            unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0,
            "journal busy"
        );
        let header = json!({"version":1,"binding":source});
        if file.metadata()?.len() == 0 {
            writeln!(file, "{header}")?;
            file.sync_all()?;
        }
        file.rewind()?;
        let mut offsets = Vec::new();
        let mut reader = BufReader::new(&file);
        let mut buf = Vec::new();
        let mut at = 0;
        loop {
            buf.clear();
            let n = reader
                .by_ref()
                .take((FRAME_LIMIT + 2) as u64)
                .read_until(b'\n', &mut buf)?;
            if n == 0 {
                break;
            }
            ensure!(n <= FRAME_LIMIT + 1, "oversized journal record");
            if at == 0 {
                ensure!(
                    buf.ends_with(b"\n") && serde_json::from_slice::<Value>(&buf)? == header,
                    "journal binding mismatch"
                );
            } else if !buf.ends_with(b"\n") {
                // Acknowledgement requires sync_data after the final newline.
                // Preserve every complete record, remove only a torn last write.
                file.set_len(at)?;
                file.sync_all()?;
                break;
            } else {
                offsets.push(at);
            }
            at += n as u64;
        }
        // A prior owner may have died between the header and the directory
        // barrier. Never acknowledge an event before both are durable.
        file.sync_data()?;
        File::open(
            path.parent()
                .filter(|p| !p.as_os_str().is_empty())
                .unwrap_or(Path::new(".")),
        )?
        .sync_all()?;

        RunLog::recover(
            source,
            Self {
                file,
                offsets,
                poisoned: false,
            },
        )
    }
}

impl EventStore for FileStore {
    fn through(&self) -> u64 {
        self.offsets.len() as u64
    }
    fn read(&mut self, seq: u64) -> Result<Value> {
        let i = usize::try_from(seq)?
            .checked_sub(1)
            .context("sequence starts at one")?;
        let from = *self.offsets.get(i).context("missing event")?;
        let end = match self.offsets.get(i + 1) {
            Some(n) => *n,
            None => self.file.metadata()?.len(),
        };
        ensure!(
            end > from && end - from <= FRAME_LIMIT as u64 + 1,
            "invalid journal span"
        );
        self.file.seek(SeekFrom::Start(from))?;
        let mut bytes = vec![0; (end - from) as usize];
        self.file.read_exact(&mut bytes)?;
        Ok(serde_json::from_slice(&bytes)?)
    }
    fn append(&mut self, seq: u64, event: &Value) -> Result<()> {
        ensure!(!self.poisoned, "reopen journal after failed write");
        ensure!(seq == self.through() + 1, "runtime_event_gap");
        let mut bytes = serde_json::to_vec(event)?;
        ensure!(bytes.len() <= FRAME_LIMIT, "oversized event");
        bytes.push(b'\n');
        let start = self.file.seek(SeekFrom::End(0))?;
        self.poisoned = true;
        self.file.write_all(&bytes)?;
        self.file.sync_data()?;
        self.offsets.push(start);
        self.poisoned = false;
        Ok(())
    }
}

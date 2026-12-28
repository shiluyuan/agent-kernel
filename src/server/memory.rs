//! Optional Linux idle memory budget. One /proc pass for all warm engines.
//! Never read arguments, environments or process memory. Matching a PID in
//! this snapshot only affects accounting, never authorizes a signal.
use std::collections::{HashMap, HashSet};

pub(super) struct Target {
    pub slot: u64,
    pub generation: usize,
    pub leader: (u32, u64),
}

// None means the requested engine could not be positively identified.
pub(super) type Samples = HashMap<(u64, usize), Option<u64>>;

struct Process {
    pid: u32,
    parent: u32,
    group: u32,
    start: u64,
    pages: u64,
}

#[cfg(any(target_os = "linux", test))]
fn process(pid: u32, stat: &[u8]) -> Option<Process> {
    // Linux /proc/pid/stat fields 3, 4, 5, 22 and 24. comm can contain
    // whitespace, parentheses and arbitrary non-UTF8 bytes.
    let end = stat.iter().rposition(|b| *b == b')')?;
    let mut fields = std::str::from_utf8(&stat[end + 1..])
        .ok()?
        .split_ascii_whitespace();
    if matches!(fields.next()?, "Z" | "X" | "x") {
        return None;
    }
    Some(Process {
        pid,
        parent: fields.next()?.parse().ok()?,
        group: fields.next()?.parse().ok()?,
        start: fields.nth(16)?.parse().ok()?,
        pages: fields.nth(1)?.parse().ok()?,
    })
}

#[cfg(not(target_os = "linux"))]
fn snapshot() -> Option<(u64, Vec<Process>)> {
    None
}

#[cfg(target_os = "linux")]
fn snapshot() -> Option<(u64, Vec<Process>)> {
    use std::fs;
    // SAFETY: sysconf takes a fixed POSIX selector and no pointers.
    let page_kib = u64::try_from(unsafe { libc::sysconf(libc::_SC_PAGESIZE) }).ok()? / 1024;
    if page_kib == 0 {
        return None;
    }
    let mut processes = Vec::new();
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        if let Ok(stat) = fs::read(entry.path().join("stat"))
            && let Some(p) = process(pid, &stat)
        {
            processes.push(p);
        }
    }
    Some((page_kib, processes))
}

pub(super) fn sample(targets: &[Target]) -> Samples {
    let (page_kib, processes) = snapshot().unwrap_or_default();
    measure(targets, page_kib, &processes)
}

fn measure(targets: &[Target], page_kib: u64, processes: &[Process]) -> Samples {
    let mut result = Samples::new();
    let leaders: HashSet<_> = processes
        .iter()
        .filter(|p| p.pid == p.group)
        .map(|p| (p.pid, p.start))
        .collect();
    let mut roots = HashMap::new();
    for t in targets {
        let key = (t.slot, t.generation);
        let measured = leaders.contains(&t.leader);
        result.insert(key, measured.then_some(0));
        if measured {
            roots.insert(t.leader.0, key);
        }
    }
    // Seed each engine's direct group members first (including reparented
    // children). Then walk descendants that created a private process group.
    // Every PID contributes at most once, even in an inconsistent snapshot.
    let mut children: HashMap<u32, Vec<_>> = HashMap::new();
    let mut queue = Vec::new();
    for p in processes {
        if let Some(key) = roots.get(&p.group) {
            queue.push((p, *key));
        } else {
            children.entry(p.parent).or_default().push(p);
        }
    }
    while let Some((p, key)) = queue.pop() {
        let total = result.get_mut(&key).expect("measured engine");
        *total = total.and_then(|n| n.checked_add(p.pages.checked_mul(page_kib)?));
        if let Some(descendants) = children.remove(&p.pid) {
            queue.extend(descendants.into_iter().map(|child| (child, key)));
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_stat_with_non_utf8_name_and_embedded_parentheses() {
        let stat = b"5 (a ) b\xff) S 2 41 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 512 4096 24";
        let p = process(5, stat).unwrap();
        assert_eq!((p.parent, p.group, p.start, p.pages), (2, 41, 512, 24));
        assert!(process(5, b"broken").is_none());
        assert!(process(5, b"5 (x) Z 0 0").is_none());
    }

    #[test]
    fn one_snapshot_attributes_nested_groups_and_excludes_reused_pids() {
        let targets = [10, 20, 30].map(|pid| Target {
            slot: pid as u64,
            generation: 4,
            leader: (pid, 100),
        });
        let p = |pid, parent, group, start| Process {
            pid,
            parent,
            group,
            start,
            pages: 10,
        };
        let result = measure(
            &targets,
            4,
            &[
                p(10, 1, 10, 100),
                p(11, 1, 10, 103),
                p(12, 11, 12, 104),
                p(13, 12, 12, 105),
                p(20, 1, 20, 100),
                p(21, 20, 20, 101),
                p(30, 1, 30, 200),
                p(40, 1, 40, 100),
            ],
        );
        assert_eq!(result[&(10, 4)], Some(160));
        assert_eq!(result[&(20, 4)], Some(80));
        assert_eq!(result[&(30, 4)], None);
    }
}

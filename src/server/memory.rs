//! Optional best-effort Linux RSS sampling. Include the SDK bridge's children,
//! not just its small leader. Never consult process arguments or environments.
use std::fs;

fn process_group(stat: &str) -> Option<u32> {
    stat.rsplit_once(") ")?
        .1
        .split_whitespace()
        .nth(2)?
        .parse()
        .ok()
}

fn rss_kib(status: &str) -> Option<u64> {
    let value = status
        .lines()
        .find_map(|line| line.strip_prefix("VmRSS:"))?;
    value.split_whitespace().next()?.parse().ok()
}

pub(super) fn group_kib(leader: u32) -> Option<u64> {
    let mut found = false;
    let mut total = 0u64;
    for entry in fs::read_dir("/proc").ok()?.flatten() {
        let Ok(pid) = entry.file_name().to_string_lossy().parse::<u32>() else {
            continue;
        };
        let path = entry.path();
        let Ok(stat) = fs::read_to_string(path.join("stat")) else {
            continue;
        };
        if process_group(&stat) != Some(leader) {
            continue;
        }
        let Ok(status) = fs::read_to_string(path.join("status")) else {
            continue;
        };
        // Concurrently exiting children may already be zombies.
        if status
            .lines()
            .any(|s| s.starts_with("State:") && s.contains("zombie"))
        {
            continue;
        }
        total = total.checked_add(rss_kib(&status)?)?;
        found |= pid == leader;
    }
    found.then_some(total)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reads_only_rss_and_process_group() {
        assert_eq!(process_group("5 (a ) b) S 2 41 3"), Some(41));
        assert_eq!(process_group("broken"), None);
        assert_eq!(rss_kib("VmHWM:\t8000 kB\nVmRSS:\t124 kB\n"), Some(124));
        assert_eq!(rss_kib("VmSize: 5000 kB"), None);
    }
}

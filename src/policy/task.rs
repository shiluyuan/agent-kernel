//! Task recall and excerpt budgeting. The caller checks visibility and computes
//! Unicode matches, JSON costs and grapheme boundaries. No text or IDs are needed.

/// One authorized source. Costs count UTF-16 units after JSON escaping.
#[derive(Clone, Copy, Debug)]
pub struct Candidate {
    /// user, assistant, memory, file, summary, decision, in that order.
    pub kind: usize,
    pub priority: f64,
    pub matches: usize,
    pub cue: bool,
    /// Number of newer eligible sources, including the other priority group.
    pub age: usize,
    pub overhead: u64,
    pub size: u64,
    /// Anchor with necessary ellipses, or the full size for indivisible records.
    pub minimum: u64,
}

impl Candidate {
    fn score(&self) -> usize {
        let weight = [3, 1, 8, 2, 4, 9].get(self.kind).copied().unwrap_or(0);
        weight
            + 9 * self.matches.min(8)
            + 6 * usize::from(self.cue)
            + 6usize.saturating_sub(self.age)
    }
}

/// Plan one group at a time. Required excerpts are filled first. The caller
/// supplies their unspent budget to the optional group after grapheme cuts.
pub fn plan(
    rows: &[Candidate],
    required: bool,
    mut remaining: u64,
) -> Option<(u64, Vec<(usize, u64)>)> {
    let mut order: Vec<_> = (0..rows.len()).collect();
    order.sort_unstable_by(|&a, &b| {
        rows[b]
            .priority
            .partial_cmp(&rows[a].priority)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| rows[b].score().cmp(&rows[a].score()))
            .then(b.cmp(&a))
    });
    let mut selected = Vec::new();
    for index in order {
        let row = &rows[index];
        let limit = remaining.saturating_sub(row.overhead);
        let reserve = if required {
            row.minimum
        } else {
            // Skip an unusably short optional passage. Reserve space for
            // several distinct matches before expanding any one document.
            if limit < row.size.min(24) {
                continue;
            }
            row.minimum.max(limit.min(192).min(row.size))
        };
        if reserve == 0 || limit < reserve {
            if required {
                return None;
            }
            continue;
        }
        remaining -= row.overhead + reserve;
        selected.push((index, reserve));
    }
    // Shorter passages return unused space first. Preserve rank on ties.
    selected.sort_by_key(|&(index, reserved)| rows[index].size.saturating_sub(reserved));
    Some((remaining, selected))
}

// Safe integer budgets may exceed Wasm i32. Share only the space left after
// the preceding excerpt has been measured at its actual grapheme boundary.
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn task_share(reserved: f64, remaining: f64, count: usize) -> f64 {
    reserved + (remaining as u64 / count.max(1) as u64) as f64
}

/// Digest categories are decision, todo and preference. Protect early
/// evidence for each category and recent corrections, then fill newest first.
pub fn balance(entries: &[(usize, bool)], max: usize) -> Vec<usize> {
    if max < 4 || entries.len() <= max {
        return (entries.len().saturating_sub(max)..entries.len()).collect();
    }
    let floor = (max / 8).max(1);
    let mut quotas = [floor; 3];
    let mut keep = vec![false; entries.len()];
    for (index, &(kind, _)) in entries.iter().enumerate() {
        if let Some(count) = quotas.get_mut(kind)
            && *count > 0
        {
            *count -= 1;
            keep[index] = true;
        }
    }
    if max >= 8 {
        for (index, _) in entries
            .iter()
            .enumerate()
            .rev()
            .filter(|(_, e)| e.1)
            .take(floor)
        {
            keep[index] = true;
        }
    }
    let available = max - keep.iter().filter(|&&kept| kept).count();
    for slot in keep.iter_mut().rev().filter(|slot| !**slot).take(available) {
        *slot = true;
    }
    keep.into_iter()
        .enumerate()
        .filter_map(|(i, kept)| kept.then_some(i))
        .collect()
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::cell::RefCell;

    thread_local! {
        static BUFFER: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
    }

    // The synchronous caller writes only scalars, then reads the answer from
    // the same allocation via a fresh view in case linear memory has grown.
    #[unsafe(no_mangle)]
    pub extern "C" fn task_rows(values: usize) -> *mut f64 {
        BUFFER.with_borrow_mut(|buffer| {
            buffer.resize(values, 0.0);
            buffer.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_plan(required: bool, remaining: f64) -> i32 {
        BUFFER.with_borrow_mut(|buffer| {
            let (rows, _) = buffer.as_chunks::<8>();
            let rows: Vec<_> = rows
                .iter()
                .map(|v| Candidate {
                    kind: v[0] as usize,
                    priority: v[1],
                    matches: v[2] as usize,
                    cue: v[3] != 0.0,
                    age: v[4] as usize,
                    overhead: v[5] as u64,
                    size: v[6] as u64,
                    minimum: v[7] as u64,
                })
                .collect();
            let Some((left, selected)) = plan(&rows, required, remaining as u64) else {
                return -1;
            };
            if let Some(first) = buffer.first_mut() {
                *first = left as f64;
            }
            for (i, &(index, reserve)) in selected.iter().enumerate() {
                buffer[2 * i + 1] = index as f64;
                buffer[2 * i + 2] = reserve as f64;
            }
            selected.len() as i32
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn task_balance(max: usize) -> usize {
        BUFFER.with_borrow_mut(|buffer| {
            let (entries, _) = buffer.as_chunks::<2>();
            let entries: Vec<_> = entries
                .iter()
                .map(|&[kind, correction]| (kind as usize, correction != 0.0))
                .collect();
            let selected = balance(&entries, max);
            for (value, &index) in buffer.iter_mut().zip(&selected) {
                *value = index as f64;
            }
            selected.len()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ROW: Candidate = Candidate {
        kind: 0,
        priority: 0.0,
        matches: 0,
        cue: false,
        age: 0,
        overhead: 30,
        size: 500,
        minimum: 2,
    };

    #[test]
    fn rank_uses_priority_then_relevance_then_reverse_input_order() {
        let rows = [
            Candidate {
                priority: 0.5,
                age: 50,
                ..ROW
            },
            Candidate {
                matches: 1,
                age: 50,
                ..ROW
            },
            ROW,
            Candidate {
                priority: -0.0,
                ..ROW
            },
        ];
        assert_eq!(
            plan(&rows, false, 222 * 3),
            Some((0, vec![(0, 192), (1, 192), (3, 192)]))
        );
        assert_eq!(ROW.score(), 9);
        assert_eq!(
            Candidate {
                kind: 5,
                age: 24,
                ..ROW
            }
            .score(),
            9
        );
        assert_eq!(
            Candidate {
                cue: true,
                matches: 99,
                ..ROW
            }
            .score(),
            87
        );
    }

    #[test]
    fn indivisible_overflow_is_free_or_rejects_the_whole_required_group() {
        let rows = [
            ROW,
            Candidate {
                minimum: 500,
                ..ROW
            },
        ];
        assert_eq!(plan(&rows, true, 561), None);
        assert_eq!(plan(&rows, true, 562), Some((0, vec![(1, 500), (0, 2)])));
        assert_eq!(plan(&rows, false, 54), Some((0, vec![(0, 24)])));
        assert_eq!(plan(&rows, false, 53), Some((53, vec![])));
        assert_eq!(task_share(2.0, 8_589_934_593.0, 2), 4_294_967_298.0);
    }

    #[test]
    fn digest_floors_and_corrections_use_distinct_slots() {
        let mut entries = [(0, false); 15];
        entries[1] = (1, false);
        entries[2] = (2, false);
        entries[4] = (0, true);
        assert!(balance(&entries, 0).is_empty());
        assert_eq!(balance(&entries, 2), vec![13, 14]);
        assert_eq!(balance(&entries, 4), vec![0, 1, 2, 14]);
        assert_eq!(balance(&entries, 8), vec![0, 1, 2, 4, 11, 12, 13, 14]);
    }
}

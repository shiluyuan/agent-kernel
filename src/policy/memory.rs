//! Recall decisions on numeric evidence. Text, vectors, embeddings and access
//! checks stay in the host. Scores never carry identifiers across owners.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u8)]
pub enum Method {
    Keyword = 1,
    Concept,
    Hint,
    Embedding,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Match {
    pub score: f64,
    pub method: Option<Method>,
}

#[derive(Clone, Copy, Default)]
pub struct Evidence {
    pub keyword: f64,
    pub concept: f64,
    pub norm_product: f64,
    pub hint: f64,
    pub embedding: f64,
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn recall_cosine(dot: f64, norm_product: f64) -> f64 {
    if norm_product > 0.0 {
        (dot / norm_product).clamp(0.0, 1.0)
    } else {
        0.0
    }
}

// Only the stored-vector adapter needs the cosine noise floor. An external
// similarity provider already returns calibrated relevance in [0, 1].
#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn recall_embedding(cosine: f64) -> f64 {
    if cosine.is_finite() && cosine >= 0.6 {
        cosine.min(1.0)
    } else {
        0.0
    }
}

impl Evidence {
    pub fn evaluate(self, learned_unpinned: bool, tentative: bool, review: bool) -> Option<Match> {
        if !(0.0..=1.0).contains(&self.embedding) || !(0.0..=1.0).contains(&self.hint) {
            return None;
        }
        let mut score = recall_cosine(self.keyword + self.concept, self.norm_product);
        let mut method = if self.concept > self.keyword {
            Method::Concept
        } else {
            Method::Keyword
        };
        for (candidate, kind) in [
            (self.hint, Method::Hint),
            (self.embedding, Method::Embedding),
        ] {
            if candidate > score {
                (score, method) = (candidate, kind);
            }
        }
        if !review && ((learned_unpinned && score < 0.15) || (tentative && score < 0.35)) {
            return None;
        }
        Some(Match {
            score: if tentative { score * 0.5 } else { score },
            method: (score >= 0.15).then_some(method),
        })
    }
}

/// Rows have already been authorized and arranged in host-specific tie order.
/// Keep only the top k; a later page can be merged with these same k rows.
pub fn rank(scores: &[f64], limit: usize) -> Vec<usize> {
    let mut order: Vec<_> = (0..scores.len())
        .filter(|&i| (0.0..=1.0).contains(&scores[i]))
        .collect();
    let compare = |a: &usize, b: &usize| scores[*b].total_cmp(&scores[*a]).then(a.cmp(b));
    if limit < order.len() {
        order.select_nth_unstable_by(limit, compare);
        order.truncate(limit);
    }
    order.sort_unstable_by(compare);
    order
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn recall_length(length: usize) -> bool {
    (5..=512).contains(&length)
}

#[cfg_attr(target_arch = "wasm32", unsafe(no_mangle))]
pub extern "C" fn recall_candidate(
    length: usize,
    transient: bool,
    restricted: bool,
    preference: bool,
    correction: bool,
) -> bool {
    recall_length(length) && !transient && !restricted && (preference || correction)
}

#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    use std::cell::{Cell, RefCell};

    thread_local! {
        static METHOD: Cell<u8> = const { Cell::new(0) };
        static SCORES: RefCell<Vec<f64>> = const { RefCell::new(Vec::new()) };
        static ORDER: RefCell<Vec<usize>> = const { RefCell::new(Vec::new()) };
    }

    // Caller copies numeric inputs immediately. Do not keep views across a call
    // that can grow linear memory, or reenter the host between these operations.
    #[unsafe(no_mangle)]
    pub extern "C" fn recall_scores(count: usize) -> *mut f64 {
        SCORES.with_borrow_mut(|v| {
            v.resize(count, 0.0);
            v.as_mut_ptr()
        })
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn recall_rank(limit: usize) -> *const usize {
        let order = SCORES.with_borrow(|v| rank(v, limit));
        let ptr = order.as_ptr();
        ORDER.set(order);
        ptr
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn recall_count() -> usize {
        ORDER.with_borrow(Vec::len)
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn recall_method() -> u8 {
        METHOD.get()
    }

    #[unsafe(no_mangle)]
    pub extern "C" fn recall_score(
        keyword: f64,
        concept: f64,
        norm_product: f64,
        hint: f64,
        embedding: f64,
        learned: bool,
        tentative: bool,
        review: bool,
    ) -> f64 {
        let e = Evidence {
            keyword,
            concept,
            norm_product,
            hint,
            embedding,
        };
        let result = e.evaluate(learned, tentative, review);
        METHOD.set(result.and_then(|r| r.method).map_or(0, |m| m as u8));
        result.map_or(-1.0, |r| r.score)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn relevance_thresholds_and_provenance() {
        let e = Evidence {
            keyword: 3.0,
            concept: 7.0,
            norm_product: 20.0,
            embedding: 0.5,
            ..Default::default()
        };
        let m = e.evaluate(true, true, false).unwrap();
        assert_eq!(
            m,
            Match {
                score: 0.25,
                method: Some(Method::Concept)
            }
        );
        assert!(Evidence::default().evaluate(true, false, false).is_none());
        assert_eq!(
            Evidence::default()
                .evaluate(true, true, true)
                .unwrap()
                .method,
            None
        );
        assert_eq!(recall_embedding(0.59), 0.0);
        assert_eq!(recall_embedding(1.00001), 1.0);
    }
    #[test]
    fn deterministic_ties_and_non_finite_input() {
        let scores = [0.4, 0.8, 0.8, 0.6, f64::NAN, -1.0];
        assert!(rank(&scores, 0).is_empty());
        assert_eq!(rank(&scores, 2), vec![1, 2]);
        assert_eq!(rank(&scores, 100), vec![1, 2, 3, 0]);
    }
}

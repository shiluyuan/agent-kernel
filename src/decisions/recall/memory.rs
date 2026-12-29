use crate::policy::memory::{self, Evidence, Method};
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

#[derive(Deserialize)]
pub(super) struct Terms {
    text: String,
    // Preserve pre-indexed v1 vectors when an existing index supplies its labels.
    concepts: Option<Vec<String>>,
}

type Vector = Vec<(String, f64)>;
const MAX_TERMS: usize = 32_768;

fn term_limit() -> Value {
    super::limit(MAX_TERMS, "unique terms per text")
}

pub(super) fn vector(input: Terms) -> Value {
    terms(input).map_or_else(term_limit, |terms| json!(terms))
}

fn terms(input: Terms) -> Option<Vector> {
    const STOP: &str = "请你 帮我 一下 以后 今后 喜欢 之前 这个 怎么 能否 可以 我的 请问 需要 what that the how for you please help this can with from my your to an or and in is are of me as on it";
    let mut seen = HashSet::new();
    let mut vector = Vec::new();
    let mut add = |term: &str, weight| {
        if !STOP.split(' ').any(|s| s == term) && seen.insert(term.to_owned()) {
            if vector.len() == MAX_TERMS {
                return None;
            }
            vector.push((term.to_owned(), weight));
        }
        Some(())
    };
    if let Some(known) = input.concepts {
        for concept in known {
            add(&format!("#{concept}"), 3.)?;
        }
    } else {
        for concept in super::concepts::matches(&input.text) {
            add(&format!("#{concept}"), 3.)?;
        }
    }
    for run in re!(r"\p{sc=Han}+|[a-z0-9][a-z0-9+#-]*").find_iter(&input.text) {
        let word = run.as_str();
        if word.is_ascii() {
            if word.len() > 1 {
                add(word, 1.5)?;
            }
        } else {
            for (pair, _) in super::bigrams(word) {
                add(pair, 1.)?;
            }
        }
    }
    Some(vector)
}

#[derive(Deserialize)]
pub(super) struct Request {
    query: Vector,
    content: Terms,
    hints: Vec<Terms>,
    embedding: f64,
    unpinned: bool,
    tentative: bool,
    review: bool,
}

pub(super) fn score(req: Request) -> Result<Value> {
    if req.query.len() > MAX_TERMS {
        return Ok(term_limit());
    }
    ensure!(
        req.query.iter().all(|(_, w)| w.is_finite()),
        "invalid query weights"
    );
    let query: HashMap<_, _> = req.query.into_iter().collect();
    let norm = query.values().map(|x| x * x).sum::<f64>().sqrt();
    let overlap = |input| {
        let (mut keyword, mut concept, mut squares) = (0., 0., 0.);
        for (term, weight) in terms(input)? {
            squares += weight * weight;
            if let Some(w) = query.get(&term) {
                if term.starts_with('#') {
                    concept += weight * w;
                } else {
                    keyword += weight * w;
                }
            }
        }
        Some(Evidence {
            keyword,
            concept,
            norm_product: norm * squares.sqrt(),
            ..Default::default()
        })
    };
    let Some(mut evidence) = overlap(req.content) else {
        return Ok(term_limit());
    };
    evidence.embedding = req.embedding;
    for hint in req.hints {
        let Some(h) = overlap(hint) else {
            return Ok(term_limit());
        };
        evidence.hint = evidence
            .hint
            .max(memory::recall_cosine(h.keyword + h.concept, h.norm_product));
    }
    let Some(hit) = evidence.evaluate(req.unpinned, req.tentative, req.review) else {
        return Ok(Value::Null);
    };
    let mut result = json!({"score":hit.score});
    if let Some(method) = hit.method {
        result["method"] = match method {
            Method::Concept => "concept",
            Method::Hint => "hint",
            Method::Embedding => "embedding",
            Method::Keyword => "keyword",
        }
        .into();
    }
    Ok(result)
}

pub(super) fn review(text: &str) -> bool {
    re!(r"(?i)回顾约定|我的偏好|记得我|记住了什么|my preferences|what (?:do you )?(?:remember|know) about me").is_match(text)
}

pub(super) fn skip(normal: &str) -> bool {
    re!(r"(?i)(?:别|不要|不必|禁止|无需|不用|不许|不|忽略|跳过)(?:再)?(?:用|使用|参考|调用|引入|读取|引用|查阅|带入|检索)?(?:我|我的|任何|所有|之前|之前的|以前|以前的|历史|长期|个人|已有|已保存|已保存的|跨会话|跨对话|过去的|的){0,4}(?:偏好|记忆)|(?-u:\b)(?:(?:don['’]t|do not|never) (?:use|read|recall|include|consult|access)|without(?: using)?|ignore|skip) (?:(?:any|my|all|the|prior|personal|saved|stored|existing|long[- ]term) ){0,4}(?:memor(?:y|ies)|preferences)(?-u:\b)").is_match(normal)
}

pub(super) fn candidate(text: &str, normal: &str, correction: bool) -> bool {
    let transient = re!(
        r"(?i)[?？]|本次|这次|仅限|临时|只限|别记|(?:不要|不用|不必)(?:再)?(?:记|保存)|忘记|撤回|(?-u:\b)(?:just this once|do not remember|forget)(?-u:\b)"
    );
    let sensitive = re!(
        r"(?i)密码|密钥|令牌|口令|病历|身份证|银行卡|手机号|验证码|住址|https?:|@|(?:^|[^a-z0-9])(?:[a-z]{1,8}_)?(?:sk[-_]|gh[pousr]_|github_pat_)|[0-9]{7}|(?-u:\b)(?:password|bearer|secret|token|api[ _-]?key|sk-)(?-u:\b)"
    );
    let preference = re!(
        r"(?i)以后|今后|一律|请记住|我(?:更?喜欢|习惯|偏好)|纠正|说错了|不是.+而是|(?-u:\b)(?:i prefer|remember that|from now on|always|instead of)(?-u:\b)"
    );
    memory::recall_candidate(
        super::units(text),
        transient.is_match(text) || skip(normal),
        text.contains(['\n', '\r', '\x60', '>', '“', '”', '「', '」', '"'])
            || sensitive.is_match(normal),
        preference.is_match(text),
        correction,
    )
}

//! Workspace ingress. Identifiers are request-local equality slots. The host
//! checks encoding and supplies only type facts, lengths and closed enums.
//! In particular, tool answers, prompts and draft instructions stay local.
use super::Turn;
use serde_json::{Value, json};
use std::collections::HashSet;

const INVALID: &str = "INVALID_INPUT";
const UNSUPPORTED: &str = "UNSUPPORTED";
const LIMIT: usize = 64;

const DRAFT_LISTS: [&str; 5] = [
    "steps",
    "parameters",
    "requiredTools",
    "outputs",
    "acceptance",
];
const DEFAULTS: [&str; 2] = ["parameters", "requiredTools"];

pub(super) fn fields() -> Value {
    let mut controls = json!({});
    for (kind, extra) in [
        ("approve", &["requestId", "optionId"][..]),
        ("answer", &["requestId", "answers"]),
        ("steer", &["text", "expectedTurnId"]),
        ("cancel", &[]),
    ] {
        controls[kind] = json!(
            [
                &["type", "sessionId", "runId", "clientRequestId"][..],
                extra
            ]
            .concat()
        );
    }
    json!({
        "turn": ["sessionId","clientRequestId","text","mode","references","expectedConfigRevision",
                 "required","resumeRunId","modelId","revise","useMemory","skills"],
        "modes": ["send","queue","insert"],
        "features": ["versionedReferences","pinnedConfig"],
        "references": ["resourceId","version","selectionId"],
        "skills": ["skillId","version"],
        "limit": LIMIT,
        "controls": controls,
        "draft": ([&["name","useWhen"][..], &DRAFT_LISTS].concat()),
        "defaults": DEFAULTS,
    })
}

type Check = Result<(), &'static str>;
fn require(valid: bool) -> Check {
    valid.then_some(()).ok_or(INVALID)
}

// Invalid members take precedence over duplicates in subsequent members.
// A reference identifies a selection, a skill identifies all its versions.
fn distinct(rows: &Value, skill: bool) -> Check {
    let Some(rows) = rows.as_array() else {
        return Err(INVALID);
    };
    require(rows.len() <= LIMIT)?;
    let mut seen = HashSet::new();
    for row in rows {
        let Some(ids) = row.as_array() else {
            return Err(UNSUPPORTED);
        };
        let mut slots = ids.iter().map(Value::as_u64);
        let first = slots.next().flatten().ok_or(INVALID)?;
        let version = slots.next().flatten().ok_or(INVALID)?;
        let selection = match slots.next() {
            Some(Some(n)) => Some(n),
            Some(None) => return Err(INVALID),
            None => None,
        };
        require(slots.next().is_none() && (!skill || selection.is_none()))?;
        require(seen.insert((first, if skill { 0 } else { version }, selection)))?;
    }
    Ok(())
}

fn turn(p: &Value) -> Check {
    require(p["clientRequestId"] == true && p.get("resumeRunId").is_none_or(|v| v == true))?;
    let flags = Turn {
        mode: p["mode"].as_str().map(str::to_owned),
        resume: p.get("resumeRunId").is_some(),
        references: p["attached"] == true,
        skills: p["selected"] == true,
        model: p.get("modelId").is_some(),
        revision: p.get("expectedConfigRevision").is_some(),
        memory: p.get("useMemory").is_some(),
        revise: p["revise"] == true,
        required: p["required"] == true,
        supported: p["supported"] == true,
        pinned: p["pinned"] == true,
        text_valid: valid_text(&p["text"]),
        text_empty: p["text"] == 0,
    };
    if let Some(error) = flags.rejection() {
        return Err(error);
    }
    for field in ["modelId", "expectedConfigRevision", "useMemory"] {
        require(p.get(field).is_none_or(|v| v == true))?;
    }
    for field in ["skills", "references"] {
        if let Some(rows) = p.get(field) {
            distinct(rows, field == "skills")?;
        }
    }
    Ok(())
}

pub(super) fn valid_text(length: &Value) -> bool {
    matches!(length.as_u64(), Some(1..=20_000))
}

pub(super) fn rejection(op: &str, p: &Value) -> Option<&'static str> {
    match op {
        "submit" => turn(p),
        "control" => require(
            p["runId"] == true
                && p["clientRequestId"] == true
                && match p["type"].as_str() {
                    Some("prompt") => {
                        valid_text(&p["text"])
                            && p.get("limit")
                                .is_none_or(|n| matches!(n.as_u64(), Some(1..=128)))
                    }
                    Some("approve") => p["requestId"] == true && p["optionId"] == true,
                    Some("answer") => p["requestId"] == true && p["answers"] == true,
                    Some("steer") => valid_text(&p["text"]) && p["expectedTurnId"] == true,
                    Some("cancel") => true,
                    _ => false,
                },
        ),
        "draft" => require(DRAFT_LISTS.iter().all(|key| {
            p[key]
                .as_u64()
                .is_some_and(|n| n <= LIMIT as u64 && (n > 0 || DEFAULTS.contains(key)))
        })),
        "reorder" => require(
            matches!(
                (p.get("before"), p.get("after")),
                (None, None) | (Some(Value::Bool(true)), None) | (None, Some(Value::Bool(true)))
            ) && p
                .get("revision")
                .is_none_or(|n| matches!(n.as_u64(), Some(0..=9_007_199_254_740_991))),
        ),
        _ => Err(INVALID),
    }
    .err()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn identity_and_error_precedence() {
        let mut p = json!({"clientRequestId":true,"mode":"send","text":1,"supported":true,
            "skills":[[0,1],[0,2]],"references":[[0,1],[0,1,2]]});
        assert_eq!(turn(&p), Err(INVALID));
        p["skills"] = json!([]);
        assert_eq!(turn(&p), Ok(()));
        p["references"] = json!([[0, 1], [0, 1]]);
        assert_eq!(turn(&p), Err(INVALID));
        p["references"] = json!([null]);
        assert_eq!(turn(&p), Err(UNSUPPORTED));
        p["text"] = json!(20001);
        assert_eq!(turn(&p), Err(INVALID));
        p["resumeRunId"] = true.into();
        p["attached"] = true.into();
        assert_eq!(turn(&p), Err(UNSUPPORTED));
    }

    #[test]
    fn insertion_draft_and_queue_limits() {
        let mut p =
            json!({"type":"prompt","clientRequestId":true,"runId":true,"text":20000,"limit":128});
        assert_eq!(rejection("control", &p), None);
        p["limit"] = 129.into();
        assert_eq!(rejection("control", &p), Some(INVALID));
        let mut draft =
            json!({"steps":1,"parameters":0,"requiredTools":0,"outputs":64,"acceptance":1});
        assert_eq!(rejection("draft", &draft), None);
        draft["outputs"] = 0.into();
        assert_eq!(rejection("draft", &draft), Some(INVALID));
        assert_eq!(
            rejection("reorder", &json!({"before":true,"after":true})),
            Some(INVALID)
        );
    }
}

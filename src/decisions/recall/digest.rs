use super::statements::{Statement, cue, split};
use crate::policy::task::balance;
use anyhow::{Result, ensure};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;

// Category order is the one used by policy::task::balance.
const KINDS: [&str; 3] = ["decision", "todo", "preference"];

pub(super) fn correction(text: &str) -> bool {
    let update = re!(
        r"(?i)改为|改成|调整为|更新为|更正为|修正为|更正[:：]|修正[:：]|(?-u:\b)(?:correct(?:ion)?\s*:|(?:change|update|switch) .{1,40} to |is now )"
    );
    update.is_match(text) && split(text).any(|s| update.is_match(s.text))
}

struct Change {
    key: String,
    category: Option<&'static str>, // None withdraws a named field or closes a task.
    explicit: bool,
}

fn field(name: &str, close: bool) -> Change {
    Change {
        key: format!("field:{}", name.trim()),
        category: (!close).then_some("decision"),
        explicit: true,
    }
}

fn english(value: &str) -> Option<Change> {
    let label = re!(
        r"^(?:(?:release|project|build|acceptance|report|output|delivery|default|target) )?(?:id|code|name|version|format|date|deadline|budget|limit|language|unit|currency|model|owner|theme|color|font|timezone|time zone)$"
    );
    if let Some(c) = re!(r"^(?:withdraw|revoke|forget|remove) (?:the )?(.+)$").captures(value)
        && label.is_match(&c[1])
    {
        return Some(field(&c[1], true));
    }
    let c = re!(r"^(?:set|change|update|switch) (?:the )?(.+?) to \S")
        .captures(value)
        .or_else(|| re!(r"^(?:the )?(.+?)(?: *[:=] *| is (?:now )?)\S").captures(value))?;
    label.is_match(&c[1]).then(|| field(&c[1], false))
}

// Bind only an explicit assignment to a named field. A bare "change it"
// must never refer to whichever field happened to appear most recently.
fn operation(normal: &str) -> Option<Change> {
    let v = normal.trim_end_matches(['。', '.', '!', ';']);
    let v = re!(r"^(?:[-*+]|[0-9]{1,3}[.)、]) +").replace(v, "");
    let v = re!(r"^(?:更正|修正|纠正|correction) *: *").replace(&v, "");
    let v = v.strip_prefix("please ").unwrap_or(&v);
    let v =
        re!(r"^(?:请|记住|最终决定|决定|最终确认|确定|以后|今后|最终|现在)[,: ]*").replace(v, "");
    let v = v.strip_prefix(['把', '将']).unwrap_or(&v);
    if let Some(c) =
        re!(r"^(待办|下一步|已完成|完成待办|取消待办|todo|done|cancel todo) *: *(.+)$").captures(v)
    {
        return Some(Change {
            key: format!("todo:{}", &c[2]),
            category: matches!(&c[1], "待办" | "下一步" | "todo").then_some("todo"),
            explicit: true,
        });
    }
    if v.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && let Some(change) = english(v)
    {
        return Some(change);
    }
    let valid = re!(r"^[\pL\pN _.-]+$");
    if let Some(c) =
        re!(r"^(?:撤回|取消|作废|忘记)(?:之前的|关于)?[: ]*(.{1,40}?)(?:的要求|的约定|的限制)?$")
            .captures(v)
        && valid.is_match(&c[1])
    {
        return Some(field(&c[1], true));
    }
    if re!(r"^(?:如果|假如|是否|能否|可以|不|禁止|取消|撤回)").is_match(v) {
        return None;
    }
    let c = re!(r"^(.{1,40}?)(?:必须(?:为|是|使用|用)|设为|改为|改成|调整为|更新为|更正为|修正为|统一用|指定为|固定为|默认为|定为) *\S")
        .captures(v)
        .or_else(|| re!(r"^(.{0,24}?(?:编号|代号|单位|币种|语言|日期|时间|格式|模型|版本|主题|颜色|字体|预算|上限|负责人|标准|口径|名称|目标|技术栈)) *(?:为|是|用|使用|采用|[:=]) *\S").captures(v))?;
    valid.is_match(&c[1]).then(|| field(&c[1], false))
}

#[derive(Deserialize)]
pub(super) struct Document {
    text: String,
    normal: Vec<Option<String>>,
}

#[derive(Deserialize)]
pub(super) struct Request {
    documents: Vec<Document>,
    #[serde(default)]
    max: u64,
}

struct Part<'a> {
    source: Statement<'a>,
    category: Option<&'static str>,
    obsolete: bool,
}

pub(super) fn resolve(mode: &str, request: Request) -> Result<Value> {
    let total = request.documents.iter().map(|doc| doc.normal.len()).sum();
    if let Some(limit) = super::batch_limit(request.documents.len(), total) {
        return Ok(limit);
    }
    let mut changes = Vec::new();
    let mut active = HashMap::<String, usize>::new();
    let mut parts = Vec::<Part>::new();
    let mut groups = Vec::new();
    for (index, doc) in request.documents.iter().enumerate() {
        let begin = parts.len();
        let mut normal = doc.normal.iter();
        for s in split(&doc.text) {
            let Some(normal) = normal.next() else {
                anyhow::bail!("missing normalization")
            };
            ensure!(
                normal.is_some() == s.assignment_span().is_some(),
                "invalid assignment span"
            );
            let change = normal.as_deref().and_then(operation).or_else(|| {
                cue(s.text).map(|(kind, _)| Change {
                    key: format!("text:{}", s.text),
                    category: Some(kind),
                    explicit: false,
                })
            });
            let Some(Change {
                key,
                category,
                explicit,
            }) = change
            else {
                continue;
            };
            if mode == "changes" {
                changes.push(if let Some(kind) = category {
                    json!({"index":index,"key":key,"action":"set","category":kind,"start":s.start,"end":s.end})
                } else {
                    json!({"index":index,"key":key,"action":"remove"})
                });
                continue;
            }
            if let Some(old) = active.remove(&key) {
                parts[old].category = None;
                parts[old].obsolete = explicit;
            }
            if category.is_some() {
                active.insert(key, parts.len());
                parts.push(Part {
                    source: s,
                    category,
                    obsolete: false,
                });
            }
        }
        ensure!(normal.next().is_none(), "unexpected normalization");
        groups.push(begin..parts.len());
    }
    if mode == "changes" {
        return Ok(Value::Array(changes));
    }

    let mut entries = Vec::new();
    let mut edits = Vec::new();
    let mut ranks = Vec::new();
    for (index, group) in groups.into_iter().enumerate() {
        let parts = &parts[group];
        if mode == "last" {
            if let Some(part) = parts.iter().rev().find(|p| p.category.is_some()) {
                entries.push(json!([index, part.source.text, part.category]));
            }
            continue;
        }
        let text = &request.documents[index].text;
        let mut edit = String::new();
        let mut start = 0;
        for p in parts.iter().filter(|p| p.obsolete) {
            edit.push_str(&text[start..p.source.raw_start]);
            start = p.source.raw_end;
        }
        if start != 0 {
            edit.push_str(&text[start..]);
            edits.push(json!([index, edit.trim_matches(super::statements::space)]));
        }
        if let Some(kind) = KINDS
            .iter()
            .position(|&k| parts.iter().any(|p| p.category == Some(k)))
        {
            let kept = parts
                .iter()
                .filter(|p| p.category.is_some())
                .map(|p| p.source.text)
                .collect::<Vec<_>>()
                .join("\n");
            ranks.push((kind, correction(&kept)));
            entries.push(json!([index, kept, KINDS[kind]]));
        }
    }
    let max = request.max.min(entries.len() as u64) as usize;
    if mode == "last" {
        entries.drain(..entries.len() - max);
    } else {
        entries = balance(&ranks, max)
            .into_iter()
            .map(|i| entries[i].take())
            .collect();
    }
    // Move the potentially long excerpts and edits into the response.
    let mut result = json!({});
    result["entries"] = Value::Array(entries);
    result["edits"] = Value::Array(edits);
    Ok(result)
}

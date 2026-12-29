use super::{MAX_STATEMENTS, batch_limit, units};
use serde::Deserialize;
use serde_json::{Value, json};

#[derive(Deserialize)]
pub(super) struct Request {
    text: String,
    #[serde(default)]
    documents: usize,
    #[serde(default)]
    used: usize,
}

pub(super) fn spans(request: Request) -> Value {
    if let Some(limit) = batch_limit(request.documents, request.used) {
        return limit;
    }
    // Count compact offsets before allocating nested JSON arrays. The extra
    // element distinguishes a full batch from an incomplete prefix.
    let spans = split(&request.text)
        .take(MAX_STATEMENTS - request.used + 1)
        .map(|s| s.assignment_span())
        .collect::<Vec<_>>();
    batch_limit(request.documents, request.used + spans.len()).unwrap_or_else(|| json!(spans))
}

// JS trim and \s include BOM and exclude NEXT LINE.
pub(super) fn space(c: char) -> bool {
    c == '\u{feff}' || (c != '\u{85}' && c.is_whitespace())
}

pub(super) struct Statement<'a> {
    pub text: &'a str,
    pub start: usize,
    pub end: usize,
    pub raw_start: usize,
    pub raw_end: usize,
}

impl Statement<'_> {
    // Long passages still supply preference cues, but never change a named field.
    pub fn assignment_span(&self) -> Option<(usize, usize)> {
        (self.end - self.start <= 512).then_some((self.start, self.end))
    }
}

fn punctuation(c: char) -> bool {
    matches!(c, '。' | '！' | '？' | '!' | '?' | '；' | ';' | '\r' | '\n')
}

// All public offsets count UTF-16. Projection ranges are private byte indices
// and include adjacent whitespace and separators in the original message.
pub(super) fn split(source: &str) -> impl Iterator<Item = Statement<'_>> {
    let mut rest = source;
    let mut offset = 0;
    let mut quoted = false;
    let mut fence: Option<&str> = None;
    std::iter::from_fn(move || {
        while !rest.is_empty() {
            let raw_start = source.len() - rest.len();
            let line = raw_start == 0 || matches!(source.as_bytes()[raw_start - 1], b'\r' | b'\n');
            let mut end = rest.len();
            let mut question = false;
            for (i, c) in rest.char_indices() {
                if punctuation(c) {
                    end = i;
                    for mark in rest[i..].chars().take_while(|&c| punctuation(c)) {
                        question |= matches!(mark, '？' | '?');
                        end += mark.len_utf8();
                    }
                    break;
                }
                if c == '.' && rest[i + 1..].chars().next().is_none_or(space) {
                    let n = rest[..i].trim_start_matches(space);
                    if line
                        && (1..=3).contains(&n.len())
                        && n.bytes().all(|b| b.is_ascii_digit())
                        && matches!(rest.as_bytes().get(i + 1), Some(b' ' | b'\t'))
                    {
                        continue;
                    }
                    end = i + 1;
                    break;
                }
            }
            let (raw, next) = rest.split_at(end);
            rest = next;
            let left = raw.trim_start_matches(space);
            let text = left.trim_end_matches(space);
            let start = offset + units(&raw[..raw.len() - left.len()]);
            offset += units(raw);
            if text.is_empty() {
                continue;
            }
            if line {
                quoted = text.starts_with('>');
                if let Some(delimiter) = fence {
                    if text.starts_with(delimiter) {
                        fence = None;
                        continue;
                    }
                } else if let b'\x60' | b'~' = text.as_bytes()[0] {
                    let n = text
                        .bytes()
                        .take_while(|&c| c == text.as_bytes()[0])
                        .count();
                    if n >= 3 {
                        fence = Some(&text[..n]);
                        continue;
                    }
                }
            }
            if !quoted && fence.is_none() && !question {
                return Some(Statement {
                    text,
                    start,
                    end: start + units(text),
                    raw_start,
                    raw_end: raw_start + end,
                });
            }
        }
        None
    })
}

// Order matters when several classifications occur in one statement. English
// word boundaries follow ECMAScript even when adjacent to Chinese characters.
pub(super) fn cue(text: &str) -> Option<(&'static str, usize)> {
    let preference = re!(
        r"(?i)记住|我(?:更?喜欢|偏好|习惯|希望)|以后|今后|始终|一律|默认|每次都|(?-u:\b)(?:i prefer|remember|always|by default|from now on)(?-u:\b)"
    );
    let decision = re!(
        r"(?i)确定|最终|决定|改为|改成|按照|统一用|必须|不得|禁止|不要|务必|要求|只用|上限|优先|验收|(?-u:\b)(?:decided?|must|never|only|do not|instead|agreed)(?-u:\b)"
    );
    let todo = re!(
        r"(?i)待办|待确认|接下来|下一步|还需要|尚未|记得|(?-u:\b)(?:todo|next step|follow up|pending)(?-u:\b)"
    );
    [
        ("preference", preference),
        ("decision", decision),
        ("todo", todo),
    ]
    .into_iter()
    .find_map(|(name, pattern)| pattern.find(text).map(|m| (name, m.start())))
}

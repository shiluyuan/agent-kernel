//! Only public summaries enter here. Fragments use UTF-16 units because a
//! JS producer can deliver the two halves of one character on separate frames.
use super::valid_id;
use serde_json::{Value, json};
use std::collections::BTreeMap;

const MAX_UNITS: usize = 2000;
const MAX_ENTRIES: usize = 8;

struct Entry {
    text: String,
    tail: Option<u16>,
    index: usize,
    complete: bool,
    truncated: bool,
}

fn high(unit: &u16) -> bool {
    (0xd800..=0xdbff).contains(unit)
}

#[derive(Default)]
pub(super) struct Summaries {
    entries: BTreeMap<String, Entry>,
}

impl Summaries {
    pub fn clear(&mut self) {
        self.entries.clear();
    }

    pub fn update(&mut self, event: &Value) -> Option<Value> {
        let complete = match event["type"].as_str()? {
            "reasoning.completed" => true,
            "reasoning.delta" => false,
            _ => return None,
        };
        let id = valid_id(&event["messageId"])?;
        let fragment = event["units"].as_array()?;
        let old = self.entries.get(id);
        if old.is_some_and(|e| e.complete || (!complete && e.truncated))
            || (old.is_none() && self.entries.len() >= MAX_ENTRIES)
            || (fragment.is_empty() && (!complete || old.is_none()))
        {
            return None;
        }
        let index = old.map_or(self.entries.len() + 1, |e| e.index);
        let mut units = vec![];
        if let Some(old) = old.filter(|_| !complete) {
            units.extend(old.text.encode_utf16());
            units.extend(old.tail);
        }
        for code in fragment.iter().take(MAX_UNITS + 1) {
            units.push(u16::try_from(code.as_u64()?).ok()?);
        }
        let truncated = units.len() > MAX_UNITS;
        if truncated {
            units.truncate(MAX_UNITS - 1);
        }
        let tail = units
            .last()
            .copied()
            .filter(|u| !complete && !truncated && high(u));
        units.retain(|u| !matches!(u, 0..=8 | 11..=12 | 14..=31 | 127..=159 | 0x202a..=0x202e | 0x2066..=0x2069));
        if units.last().is_some_and(high) {
            units.pop();
        }
        let mut text = String::from_utf16_lossy(&units);
        if truncated {
            text.push('…');
        }
        let changed = complete || old.map_or("", |e| e.text.as_str()) != text;
        let result = changed.then(|| json!({"index":index,"text":text,"complete":complete}));
        self.entries.insert(
            id.into(),
            Entry {
                text,
                tail,
                index,
                complete,
                truncated,
            },
        );
        result
    }
}

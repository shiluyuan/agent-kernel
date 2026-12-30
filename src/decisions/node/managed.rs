//! Client-side managed-host/1 delivery. The adapter projects events to
//! sequence numbers only after matching ownership and wire shape locally.
//! Private names, identifiers, arguments and event payloads never enter here.
use serde_json::{Value, json};

const MAX_IN_FLIGHT: u64 = 64;
const MAX_CURSOR: u64 = (1 << 53) - 1;

fn sequence(value: &Value) -> Option<u64> {
    value.as_u64().filter(|n| *n <= MAX_CURSOR)
}

/// Each yielded event is irrevocably delivered, even if a later event in
/// this page fails validation. Do not advance to the page end on error.
fn prefix(page: &Value) -> Option<usize> {
    let mut after = sequence(&page[0])?;
    let through = sequence(&page[1])?;
    let events = page[3].as_array()?;
    if through < after || !page[2].is_boolean() || events.len() > 64 {
        return None;
    }
    for (i, event) in events.iter().enumerate() {
        let Some(next) = sequence(event).filter(|n| *n > after && *n <= through) else {
            return Some(i);
        };
        after = next;
    }
    Some(events.len())
}

pub fn watch(page: Value) -> Value {
    json!(prefix(&page))
}

pub fn callback(facts: &Value) -> Value {
    let Some([ready, shape, duplicate, seen, active]) = facts.as_array().map(Vec::as_slice) else {
        return Value::Bool(false);
    };
    json!(
        ready == true
            && shape == true
            && duplicate == false
            && seen.as_u64().is_some_and(|n| n < 65_536)
            && active.as_u64().is_some_and(|n| n < MAX_IN_FLIGHT)
    )
}

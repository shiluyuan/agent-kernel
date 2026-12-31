//! JSON.stringify-compatible ordering used by the Rust Host storage contract.
//! ECMAScript enumerates array indices first even after Object.keys(...).sort().
use anyhow::{Result, ensure};
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(crate) fn id(s: &str, protocol: bool) -> Result<()> {
    let length = if protocol { s.chars().count() } else { s.len() };
    ensure!(
        !s.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()
            && !s.contains('\0')
            && length <= 512,
        "INVALID_INPUT"
    );
    Ok(())
}

fn index(key: &str) -> u32 {
    if key.starts_with('+') || (key.starts_with('0') && key.len() > 1) {
        return u32::MAX;
    }
    key.parse().unwrap_or(u32::MAX)
}

fn encode(v: &Value, s: &mut String, depth: usize) -> Result<()> {
    ensure!(depth <= 128, "INVALID_INPUT");
    match v {
        Value::Array(items) => {
            s.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 {
                    s.push(',');
                }
                encode(item, s, depth + 1)?;
            }
            s.push(']');
        }
        Value::Object(entries) => {
            let mut pairs: Vec<_> = entries.iter().collect();
            pairs.sort_unstable_by(|(a, _), (b, _)| {
                index(a)
                    .cmp(&index(b))
                    .then_with(|| a.encode_utf16().cmp(b.encode_utf16()))
            });
            s.push('{');
            for (i, (key, item)) in pairs.into_iter().enumerate() {
                if i != 0 {
                    s.push(',');
                }
                s.push_str(&serde_json::to_string(key)?);
                s.push(':');
                encode(item, s, depth + 1)?;
            }
            s.push('}');
        }
        Value::Number(n) => {
            let f = n.as_f64().ok_or_else(|| anyhow::anyhow!("INVALID_INPUT"))?;
            // Never collapse distinct integer IDs or request payloads onto a single
            // rounded JS number. Protocol u64 sequence numbers are decimal strings.
            if let Some(u) = n.as_u64() {
                ensure!(u as u128 == f as u128, "UNSAFE_INTEGER");
            } else if let Some(i) = n.as_i64() {
                ensure!(i as i128 == f as i128, "UNSAFE_INTEGER");
            }
            s.push_str(ryu_js::Buffer::new().format_finite(f));
        }
        _ => s.push_str(&serde_json::to_string(v)?),
    }
    Ok(())
}

pub fn canonical(value: &Value) -> Result<String> {
    let mut encoded = String::new();
    encode(value, &mut encoded, 0)?;
    Ok(encoded)
}

pub fn digest(value: &Value) -> Result<String> {
    Ok(format!(
        "{:x}",
        Sha256::digest(canonical(value)?.as_bytes())
    ))
}

pub(super) fn digest_frame(value: &Value) -> Result<String> {
    let body = canonical(value)?;
    ensure!(
        body.len() <= agent_kernel::protocol::FRAME_LIMIT,
        "FRAME_TOO_LARGE"
    );
    Ok(format!("{:x}", Sha256::digest(body.as_bytes())))
}

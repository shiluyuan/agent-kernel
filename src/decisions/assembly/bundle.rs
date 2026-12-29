//! Native entry points accept only real strings. Never accept JS projection
//! slots from a bundle file or from product-supplied grants.
use super::{Rule, Source, check_bundle_refs, fields, normalize, rows};
use anyhow::{Result, ensure};
use serde::{Serialize, Serializer, ser::SerializeMap};
use serde_json::Value;

fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}

fn logical_ref(s: &str) -> bool {
    let lower = s.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    !s.starts_with(['/', '\\', '~'])
        && s.trim_matches(js_space) == s
        && !s.chars().any(|ch| ch < ' ')
        && !s.split(['/', '\\']).any(|part| matches!(part, "." | ".."))
        && !matches!(bytes, [b'a'..=b'z', b':', b'/' | b'\\', ..])
        && !["http://", "https://", "file://"]
            .iter()
            .any(|p| lower.starts_with(p))
        && ![
            "apikey",
            "api-key",
            "api_key",
            "authorization",
            "credential",
            "password",
            "secret",
            "token",
        ]
        .iter()
        .any(|p| lower.contains(p))
        && !bytes
            .windows(4)
            .any(|w| w.starts_with(b"sk-") && w[3].is_ascii_alphanumeric())
}

fn verify_refs(resources: &Value) -> Result<()> {
    for r in resources.as_array().into_iter().flatten() {
        ensure!(
            r["ref"].as_str().is_some_and(logical_ref),
            "expected a non-secret logical resource ref"
        );
    }
    Ok(())
}

pub fn normalize_bundle(input: &Value, drivers: &[String]) -> Result<Value> {
    let output = normalize(
        "bundle",
        input,
        Source {
            drivers,
            projected: false,
        },
    )?;
    verify_refs(&output["resources"])?;
    Ok(output)
}

pub fn normalize_grants(input: &Value) -> Result<Value> {
    let source = Source {
        drivers: &[],
        projected: false,
    };
    let output = rows("resource", input, 64, source)?;
    check_bundle_refs(&output, source)?;
    verify_refs(&output)?;
    Ok(output)
}

struct Ordered<'a>(&'a Value, &'static str);

impl Serialize for Ordered<'_> {
    fn serialize<S: Serializer>(&self, ser: S) -> Result<S::Ok, S::Error> {
        let mut map = ser.serialize_map(Some(self.0.as_object().unwrap().len()))?;
        for &(key, ref rule) in fields(self.1) {
            let Some(value) = self.0.get(key) else {
                continue;
            };
            let child = match rule {
                Rule::Object(name) | Rule::Rows(name, _) => *name,
                _ => {
                    map.serialize_entry(key, value)?;
                    continue;
                }
            };
            if let Some(items) = value.as_array() {
                map.serialize_entry(
                    key,
                    &items.iter().map(|v| Ordered(v, child)).collect::<Vec<_>>(),
                )?;
            } else {
                map.serialize_entry(key, &Ordered(value, child))?;
            }
        }
        map.end()
    }
}

/// Byte-compatible with exportAgentBundle, including its trailing newline.
pub fn export_bundle(bundle: &Value, drivers: &[String], pretty: bool) -> Result<String> {
    let normalized = normalize_bundle(bundle, drivers)?;
    let ordered = Ordered(&normalized, "bundle");
    let mut s = if pretty {
        serde_json::to_string_pretty(&ordered)?
    } else {
        serde_json::to_string(&ordered)?
    };
    s.push('\n');
    Ok(s)
}

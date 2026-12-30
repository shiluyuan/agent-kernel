//! v1 bundle, route and resource normalization. Adapters can substitute
//! per-call slots for free text. Only equality and UTF-16 length are needed.
//! Logical reference safety, identity, canonical JSON and hashing stay local.
use crate::gateway::effort::LEVELS;
use anyhow::{Result, bail, ensure};
use serde_json::{Value, json};
use std::collections::HashSet;

mod bundle;
mod drivers;
mod fields;
mod mcp;
pub use bundle::{export_bundle, normalize_bundle, normalize_grants};
pub use drivers::{
    DRIVERS, DriverDescriptor, harness_descriptors, normalize_driver, normalize_registry,
};
pub use mcp::normalize_mcp_inventory;

#[derive(Clone, Copy)]
struct Source<'a> {
    drivers: &'a [String],
    projected: bool,
}

use fields::{Rule, fields};

const BUNDLE: &str = "agent bundle";
const RUNTIME: &str = "runtime profile";
const RESOURCE: &str = "session resource";

/// Describe exactly which properties may be read, including bounded lists.
/// The adapter never serializes the caller's object, callbacks or identifiers.
fn shape(name: &str, drivers: &[String]) -> Value {
    let mut result = serde_json::Map::new();
    for &(key, ref rule) in fields(name) {
        use Rule::*;
        let descriptor = match rule {
            Object(child) => shape(child, drivers),
            Rows(child, max) => json!([max, shape(child, drivers)]),
            List(_) => json!([64, null]),
            Choice(values) | RequiredChoice(values, _) => json!({"choices": values}),
            ResourceKind => json!({"choices": fields::KINDS}),
            Backend => json!({"choices": drivers}),
            _ => Value::Null,
        };
        result.insert(key.to_owned(), descriptor);
    }
    json!({"name":name, "fields":result})
}

fn label(name: &str, key: &str) -> String {
    match (name, key) {
        ("runtime", _) => format!("{RUNTIME} {key}"),
        ("tool", _) => format!("{RUNTIME} tool {key}"),
        ("resource", _) => format!("{RESOURCE} {key}"),
        ("trigger", "enabled") => format!("{BUNDLE} trigger.enabled"),
        ("trigger", _) => format!("{BUNDLE} trigger {key}"),
        ("bundle", _) | ("profile", "requiredCapabilities") => format!("{BUNDLE} {key}"),
        _ => format!("{BUNDLE} {name}.{key}"),
    }
}

fn valid_text(v: &Value, max: usize, source: Source<'_>) -> bool {
    match v {
        Value::String(s) => {
            s.encode_utf16().count() <= max
                && s.chars().any(|c| {
                    // ECMAScript trim includes BOM and excludes NEXT LINE.
                    c == '\u{85}' || (!c.is_whitespace() && c != '\u{feff}')
                })
        }
        // JS has already measured non-blank text. Only the projection
        // creates these records. Input objects are never passed through.
        Value::Object(_) if source.projected => {
            v["slot"].is_u64()
                && v["units"]
                    .as_u64()
                    .is_some_and(|n| n > 0 && n <= max as u64)
        }
        _ => false,
    }
}

fn unique<'a>(mut items: impl Iterator<Item = &'a Value>) -> bool {
    let mut seen = HashSet::new();
    items.all(|v| seen.insert(v))
}

fn rows(name: &str, input: &Value, limit: usize, source: Source<'_>) -> Result<Value> {
    let what = match name {
        "tool" => "runtime profile tool",
        "trigger" => "agent bundle trigger",
        _ => RESOURCE,
    };
    let Some(items) = input.as_array().filter(|v| v.len() <= limit) else {
        bail!("Invalid {what}s")
    };
    let mut result = Vec::with_capacity(items.len());
    for item in items {
        let singular = if name == "trigger" {
            "agent bundle triggers"
        } else {
            what
        };
        ensure!(item.is_object(), "Invalid {singular}");
        result.push(normalize(name, item, source)?);
    }
    if name == "tool" {
        ensure!(
            unique(result.iter().map(|t| &t["name"])),
            "Duplicate {what}"
        );
    }
    if name == "resource" {
        let mut seen = HashSet::new();
        ensure!(
            result.iter().all(|r| seen.insert((&r["kind"], &r["ref"]))),
            "Duplicate {what}"
        );
    }
    Ok(Value::Array(result))
}

fn normalize(name: &str, input: &Value, source: Source<'_>) -> Result<Value> {
    use Rule::*;
    let mut output = Value::Object(Default::default());
    let schema = fields(name);
    let Some(input) = input.as_object() else {
        bail!("Invalid agent bundle {name}")
    };
    for key in input.keys() {
        ensure!(schema.iter().any(|(k, _)| k == key), "Unknown {name} field");
    }
    for &(key, ref rule) in schema {
        let value = input.get(key);
        let v = value.unwrap_or(&Value::Null);
        let what = label(name, key);
        output[key] = match rule {
            RequiredChoice(choices, message) => {
                if name == "resource" && v.is_null() {
                    "read_only".into()
                } else {
                    ensure!(choices.iter().any(|s| v == *s), "{message}");
                    v.clone()
                }
            }
            ResourceKind => {
                ensure!(valid_text(v, 256, source), "Invalid {what}");
                v.clone()
            }
            Optional(_) | Choice(_) | Revision | Flag if value.is_none() => continue,
            Text(max) | Optional(max) => {
                ensure!(valid_text(v, *max, source), "Invalid {what}");
                v.clone()
            }
            Backend => {
                ensure!(source.drivers.iter().any(|d| v == d), "Invalid {what}");
                v.clone()
            }
            Choice(choices) => {
                ensure!(choices.iter().any(|s| v == *s), "Invalid {what}");
                v.clone()
            }
            Flag => {
                ensure!(v.is_boolean(), "Invalid {what}");
                v.clone()
            }
            Revision => {
                ensure!(
                    v.as_u64().is_some_and(|n| n <= 9_007_199_254_740_991),
                    "Invalid {what}"
                );
                v.clone()
            }
            List(default) => {
                if value.is_none() || (v.is_null() && matches!(name, "capabilities" | "profile")) {
                    if name == "permissions" {
                        continue;
                    }
                    json!(default)
                } else {
                    let Some(items) = v.as_array().filter(|items| items.len() <= 64) else {
                        bail!("Invalid {what}")
                    };
                    ensure!(
                        items.iter().all(|item| valid_text(item, 256, source)),
                        "Invalid {what}"
                    );
                    ensure!(unique(items.iter()), "Duplicate {what}");
                    v.clone()
                }
            }
            Rows(child, limit) => {
                if value.is_none() || (*child == "trigger" && v.is_null()) {
                    if name == "runtime" {
                        continue;
                    }
                    json!([])
                } else {
                    rows(child, v, *limit, source)?
                }
            }
            Object(child) => {
                if v.is_null() && *child != "profile" {
                    normalize(child, &json!({}), source)?
                } else {
                    normalize(child, v, source)?
                }
            }
        };
    }
    if matches!(name, "runtime" | "profile") {
        if input.contains_key("capabilities") {
            let alias = output["capabilities"].clone();
            let required = output["requiredCapabilities"].clone();
            ensure!(
                required == json!(["stream"]) || required == alias,
                "capabilities and requiredCapabilities conflict"
            );
            output["requiredCapabilities"] = alias;
        }
        // `capabilities` is a product-facing input alias. It must never be
        // materialized in the canonical legacy profile when the alias was
        // omitted, otherwise existing bundle hashes would change merely from
        // adding the compatibility field to the schema.
        output.as_object_mut().unwrap().remove("capabilities");
    }
    if name == "runtime" && !output["reasoningEffort"].is_null() {
        ensure!(
            !output["modelRef"].is_null() || !output["model"].is_null(),
            "Invalid runtime profile reasoningEffort"
        );
    }
    if name == "bundle" {
        check_bundle_refs(&output["resources"], source)?;
    }
    Ok(output)
}

fn check_bundle_refs(resources: &Value, source: Source<'_>) -> Result<()> {
    for r in resources.as_array().into_iter().flatten() {
        ensure!(
            valid_text(&r["ref"], 256, source),
            "Invalid session resource ref"
        );
    }
    Ok(())
}

/// Internal binding ABI for preprojected facts. Native callers should use
/// normalize_bundle and normalize_grants for untrusted public documents.
#[doc(hidden)]
pub fn call(op: &str, arg: Value) -> Result<Value> {
    let drivers = &drivers::BACKENDS;
    let input = &arg["input"];
    let source = Source {
        drivers,
        projected: true,
    };
    let result = match op {
        "shapes" => {
            return Ok(json!({
                "mcp":*mcp::SHAPE,
                "driver":*drivers::SHAPE,
                "registry":[DRIVERS.len(),*drivers::SHAPE],
                "runtime":shape("runtime",drivers),
                "bundle":shape("bundle",drivers),
                "resources":[64,shape("resource",drivers)]
            }));
        }
        "mcp" => mcp::normalize(input, source),
        "driver" => drivers::spec(input, source),
        "registry" => drivers::registry(input, source),
        "bundle" | "runtime" => normalize(op, input, source),
        "resources" => rows("resource", input, 64, source).and_then(|resources| {
            if arg["custom"] == true {
                check_bundle_refs(&resources, source)?;
            } else {
                for r in resources.as_array().into_iter().flatten() {
                    ensure!(
                        fields::KINDS.iter().any(|s| r["kind"] == *s),
                        "Unsupported session resource kind"
                    );
                }
            }
            Ok(resources)
        }),
        _ => bail!("invalid assembly operation"),
    };
    Ok(match result {
        Ok(value) => json!({"value":value}),
        Err(error) => json!({"error":error.to_string()}),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn schema_rejects_unknown_fields_and_enforces_utf16_limits() {
        let source = Source {
            drivers: &["dsh".to_string()],
            projected: false,
        };
        let mut bundle = json!({
            "kind":"agent-kernel.agent-bundle","schemaVersion":"agent.bundle/v1",
            "id":"a","displayName":"🙂".repeat(64),"version":"1",
            "profile":{"backend":"dsh","workspaceRef":"w","policyRef":"p"}
        });
        let result = normalize_bundle(&bundle, source.drivers).unwrap();
        let mut forged = bundle.clone();
        forged["id"] = json!({"slot":0,"units":3});
        assert!(normalize_bundle(&forged, source.drivers).is_err());
        assert!(normalize_grants(&json!([{"kind":"file","ref":{"slot":1,"units":2}}])).is_err());
        assert_eq!(result["profile"]["requiredCapabilities"], json!(["stream"]));
        assert_eq!(result["capabilities"]["tools"], json!([]));
        bundle["displayName"] = "🙂".repeat(65).into();
        assert!(normalize("bundle", &bundle, source).is_err());
        bundle["displayName"] = "ok".into();
        bundle["profile"]["environment"] = json!({});
        assert!(normalize("bundle", &bundle, source).is_err());
        assert!(!valid_text(&json!("\u{feff}"), 1, source));
        assert!(valid_text(&json!("\u{85}"), 1, source));
    }

    #[test]
    fn opaque_slots_have_the_same_equality_and_defaults_as_public_strings() {
        let slot = json!({"slot":0,"units":3});
        let mut profile = json!({"sessionId":slot,"backend":"dsh","policyRef":slot,"workspaceRef":slot,
            "skills":[slot,slot],"reasoningEffort":"medium"});
        let source = Source {
            drivers: &["dsh".to_string()],
            projected: true,
        };
        assert_eq!(
            normalize("runtime", &profile, source)
                .unwrap_err()
                .to_string(),
            "Duplicate runtime profile skills"
        );
        profile["skills"] = json!([slot]);
        assert!(normalize("runtime", &profile, source).is_err());
        profile["modelRef"] = slot.clone();
        assert_eq!(
            normalize("runtime", &profile, source).unwrap()["skills"][0],
            slot
        );
        let resources = json!([{"kind":"file","ref":slot},{"kind":"repository","ref":slot}]);
        let entries = rows("resource", &resources, 64, source).unwrap();
        assert_eq!(entries[1]["access"], "read_only");
        assert!(rows("resource", &json!([resources[0], resources[0]]), 64, source).is_err());
    }
}

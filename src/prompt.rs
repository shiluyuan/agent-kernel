use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Part {
    Text(String),
    Parameter { parameter: String },
}

pub fn parameters(parts: &[Part]) -> BTreeSet<&str> {
    parts
        .iter()
        .filter_map(|part| match part {
            Part::Parameter { parameter } => Some(parameter.as_str()),
            Part::Text(_) => None,
        })
        .collect()
}

pub fn validate(parts: &[Part]) -> Result<()> {
    ensure!(
        !parts.is_empty() && parts.len() <= 128,
        "invalid prompt parts"
    );
    ensure!(parameters(parts).len() <= 32, "too_many_prompt_parameters");
    let size: usize = parts
        .iter()
        .map(|part| match part {
            Part::Text(text) => text.len(),
            Part::Parameter { parameter } => parameter.len(),
        })
        .sum();
    ensure!(size > 0 && size <= 65536, "invalid prompt size");
    Ok(())
}

pub fn render(parts: &[Part], values: Option<&BTreeMap<String, String>>) -> Result<String> {
    let empty = BTreeMap::new();
    let values = values.unwrap_or(&empty);
    let names = parameters(parts);
    ensure!(
        names.len() == values.len() && values.keys().all(|key| names.contains(key.as_str())),
        "prompt_parameters_mismatch"
    );
    let mut text = String::new();
    for part in parts {
        let value = match part {
            Part::Text(literal) => literal,
            Part::Parameter { parameter } => {
                let value = &values[parameter];
                ensure!(!value.trim().is_empty(), "empty_prompt_parameter");
                value
            }
        };
        ensure!(text.len() + value.len() <= 65536, "rendered_prompt_limit");
        text.push_str(value);
    }
    Ok(text)
}

//! Counts stay decimal on the wire. Rates are scaled by 10^12 per million,
//! so the sum of products gives an exact cost with 18 fractional places.
use super::{LIMIT, valid_id};
use num_bigint::BigUint;
use serde_json::{Value, json};
use std::collections::BTreeMap;

pub(super) const FIELDS: [&str; 5] = ["input", "output", "cacheRead", "cacheWrite", "reasoning"];
type Counts = [Option<BigUint>; FIELDS.len()];

fn digits(s: &str, max: usize) -> bool {
    !s.is_empty()
        && s.len() <= max
        && (s == "0" || !s.starts_with('0'))
        && s.bytes().all(|b| b.is_ascii_digit())
}

fn counts(raw: &Value) -> Option<Counts> {
    let mut values = Counts::default();
    for (i, field) in FIELDS.iter().enumerate() {
        let value = &raw[*field];
        if !value.is_null() {
            let decimal = value.as_str().filter(|s| digits(s, 64))?;
            values[i] = Some(decimal.parse().ok()?);
        }
    }
    Some(values)
}

fn rate(s: &str) -> Option<BigUint> {
    let (whole, part) = s.split_once('.').unwrap_or((s, "0"));
    if !digits(whole, 18)
        || part.is_empty()
        || part.len() > 12
        || !part.bytes().all(|c| c.is_ascii_digit())
    {
        return None;
    }
    format!("{whole}{part:0<12}").parse().ok()
}

fn cost(total: BigUint) -> String {
    let number = format!("{total:019}");
    let (whole, fraction) = number.split_at(number.len() - 18);
    let fraction = fraction.trim_end_matches('0');
    if fraction.is_empty() {
        whole.into()
    } else {
        format!("{whole}.{fraction}")
    }
}

struct Price {
    model: String,
    currency: String,
    version: String,
    rates: Vec<(usize, BigUint)>,
}

impl Price {
    fn parse(raw: &Value) -> Result<Self, &'static str> {
        let invalid = "Invalid versioned price";
        let model = valid_id(&raw["model"]).ok_or(invalid)?;
        let currency = raw["currency"]
            .as_str()
            .filter(|s| s.len() == 3 && s.bytes().all(|c| c.is_ascii_uppercase()))
            .ok_or(invalid)?;
        let version = raw["version"]
            .as_str()
            .filter(|s| {
                (1..=64).contains(&s.len())
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
            })
            .ok_or(invalid)?;
        let source = raw["perMillion"].as_object().ok_or(invalid)?;
        let mut rates = vec![];
        for (key, value) in source {
            let error = "Invalid per-million rate";
            let field = FIELDS.iter().position(|f| *f == key).ok_or(error)?;
            rates.push((field, value.as_str().and_then(rate).ok_or(error)?));
        }
        if !source.contains_key("input") || !source.contains_key("output") {
            return Err("Missing per-million rate");
        }
        Ok(Self {
            model: model.into(),
            currency: currency.into(),
            version: version.into(),
            rates,
        })
    }
}

struct Observation {
    revision: u64,
    values: Counts,
    model: Option<String>,
}

#[derive(Default)]
pub(super) struct Meter {
    price: Option<Price>,
    model: Option<String>,
    baseline: Counts,
    high: Counts,
    observations: BTreeMap<String, Observation>,
    latest: String,
    scope: Option<String>,
    mode: Option<String>,
    issue: Option<&'static str>,
}

impl Meter {
    pub fn new(arg: &Value) -> Result<Self, &'static str> {
        let price = (!arg["price"].is_null())
            .then(|| Price::parse(&arg["price"]))
            .transpose()?;
        let model = optional_model(&arg["model"]).ok_or("Invalid model")?;
        let baseline = counts(&arg["sessionBaseline"]).ok_or("Invalid session baseline")?;
        Ok(Self {
            price,
            model,
            high: baseline.clone(),
            baseline,
            ..Self::default()
        })
    }

    fn subtract(&self) -> bool {
        self.scope.as_deref() == Some("session") && self.mode.as_deref() != Some("delta")
    }

    pub fn record(&mut self, data: &Value) {
        if self.issue.is_none() {
            self.issue = self.insert(data).err();
        }
    }

    fn insert(&mut self, data: &Value) -> Result<(), &'static str> {
        let invalid = "invalid_usage";
        let id = valid_id(&data["observationId"]).ok_or(invalid)?;
        let revision = data["revision"]
            .as_u64()
            .filter(|n| *n > 0 && *n < 1 << 53)
            .ok_or(invalid)?;
        let scope = data["scope"]
            .as_str()
            .filter(|s| matches!(*s, "request" | "run" | "session"))
            .ok_or(invalid)?;
        let mode = data["mode"]
            .as_str()
            .filter(|s| matches!(*s, "snapshot" | "delta" | "cumulative"))
            .ok_or(invalid)?;
        let model = optional_model(&data["model"])
            .ok_or(invalid)?
            .or_else(|| self.model.clone());
        let raw = &data["counts"];
        if !raw.is_object() {
            return Err(invalid);
        }
        let values = counts(raw).ok_or(invalid)?;
        // Context gauges do not choose a billing mode or supersede a token snapshot.
        if (!raw["contextUsed"].is_null() || !raw["contextLimit"].is_null())
            && values.iter().all(Option::is_none)
        {
            return Ok(());
        }
        match self.observations.get(id) {
            Some(old) if old.revision >= revision => return Ok(()),
            None if self.observations.len() >= LIMIT => return Err("observation_limit"),
            _ => {}
        }
        if self.scope.get_or_insert_with(|| scope.into()) != scope
            || self.mode.get_or_insert_with(|| mode.into()) != mode
        {
            return Err("mixed_usage");
        }
        let mut reset = false;
        if self.subtract() {
            for (prior, current) in self.high.iter_mut().zip(&values) {
                if let Some(n) = current {
                    reset |= prior.as_ref().is_some_and(|high| n < high);
                    prior.clone_from(current);
                }
            }
        }
        id.clone_into(&mut self.latest);
        self.observations.insert(
            id.into(),
            Observation {
                revision,
                values,
                model,
            },
        );
        if reset { Err("counter_reset") } else { Ok(()) }
    }

    fn total(&self, i: usize) -> Option<BigUint> {
        if self.issue.is_some() || self.observations.is_empty() {
            return None;
        }
        if self.scope.as_deref() == Some("request") || self.mode.as_deref() == Some("delta") {
            return self
                .observations
                .values()
                .try_fold(BigUint::default(), |sum, row| {
                    Some(sum + row.values[i].as_ref()?)
                });
        }
        let latest = self.observations.get(&self.latest)?.values[i].as_ref()?;
        // The monotonicity check in insert guarantees this subtraction cannot underflow.
        Some(if self.subtract() {
            latest - self.baseline[i].as_ref()?
        } else {
            latest.clone()
        })
    }

    fn charge(&self, totals: &Counts, incomplete: bool) -> Result<String, &'static str> {
        if incomplete {
            return Err("incomplete");
        }
        if let Some(issue) = self.issue {
            return Err(issue);
        }
        if self.observations.is_empty() {
            return Err("missing_usage");
        }
        let price = self.price.as_ref().ok_or("missing_price")?;
        if self
            .observations
            .values()
            .any(|row| row.model.as_ref() != Some(&price.model))
        {
            return Err("unmatched_model");
        }
        if self.subtract() && price.rates.iter().any(|(i, _)| self.baseline[*i].is_none()) {
            return Err("missing_baseline");
        }
        let mut sum = BigUint::default();
        for (i, rate) in &price.rates {
            sum += totals[*i].as_ref().ok_or("missing_count")? * rate;
        }
        Ok(cost(sum))
    }

    pub fn report(&self, incomplete: bool) -> Value {
        let totals: Counts = std::array::from_fn(|i| self.total(i));
        let mut counts = json!({});
        for (field, n) in FIELDS.iter().zip(&totals) {
            counts[*field] = json!(n.as_ref().map(BigUint::to_string));
        }
        let cost = self.charge(&totals, incomplete);
        json!({
            "usage":{"scope":self.scope,"mode":self.mode,"observations":self.observations.len(),
                     "counts":counts,"issue":self.issue},
            "currency":self.price.as_ref().map(|p|&p.currency),
            "priceVersion":self.price.as_ref().map(|p|&p.version),
            "cost":cost.as_ref().ok(),"costIssue":cost.err()
        })
    }
}

fn optional_model(raw: &Value) -> Option<Option<String>> {
    if raw.is_null() {
        Some(None)
    } else {
        valid_id(raw).map(|id| Some(id.into()))
    }
}

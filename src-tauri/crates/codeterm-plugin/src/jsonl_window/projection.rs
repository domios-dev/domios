use super::ordered::OrderedValue;
use indexmap::IndexMap;
use serde_json::{value::RawValue, Value};
use std::collections::BTreeMap;

/// Longest string a shortened container keeps, tried in turn until the container fits.
const STRING_CAPS: [usize; 4] = [256 * 1024, 32 * 1024, 4 * 1024, 256];
/// A string that starts with this much unbroken base64 is encoded data, not text to read.
const ENCODED_SAMPLE_BYTES: usize = 4 * 1024;
const CUT_MARKER: &str = "\n[truncated]";

fn is_encoded(text: &str) -> bool {
    text.len() > ENCODED_SAMPLE_BYTES
        && text.as_bytes()[..ENCODED_SAMPLE_BYTES]
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/=_-".contains(byte))
}

fn cut_strings(value: &mut OrderedValue, cap: usize) {
    match value {
        OrderedValue::Scalar(Value::String(text)) => {
            let cap = if is_encoded(text) {
                cap.min(STRING_CAPS[3])
            } else {
                cap
            };
            if text.len() > cap {
                let mut end = cap;
                while !text.is_char_boundary(end) {
                    end -= 1;
                }
                text.truncate(end);
                text.push_str(CUT_MARKER);
            }
        }
        OrderedValue::Scalar(_) => {}
        OrderedValue::Array(values) => values.iter_mut().for_each(|value| cut_strings(value, cap)),
        OrderedValue::Object(values) => values
            .values_mut()
            .for_each(|value| cut_strings(value, cap)),
    }
}

/// A kept object or array with its long strings cut until it fits `budget`, and the bytes it then takes.
fn shorten(
    mut value: OrderedValue,
    budget: usize,
) -> Result<Option<(OrderedValue, usize)>, String> {
    for cap in STRING_CAPS {
        cut_strings(&mut value, cap);
        let bytes = serde_json::to_vec(&value)
            .map_err(|error| error.to_string())?
            .len();
        if bytes <= budget {
            return Ok(Some((value, bytes)));
        }
    }
    Ok(None)
}

#[derive(Default)]
struct Selection {
    retain: bool,
    children: BTreeMap<String, Selection>,
}

impl Selection {
    fn include(&mut self, path: &[String]) {
        if let Some((key, rest)) = path.split_first() {
            self.children.entry(key.clone()).or_default().include(rest);
        } else {
            self.retain = true;
        }
    }
}

fn select(
    raw: &RawValue,
    selection: &Selection,
    remaining: &mut usize,
) -> Result<Option<OrderedValue>, String> {
    if selection.retain {
        // A container takes at most half of what is left, so the fields after it still fit.
        if raw.get().trim_start().starts_with(['{', '[']) && raw.get().len() > *remaining / 2 {
            let value = serde_json::from_str(raw.get()).map_err(|error| error.to_string())?;
            return Ok(shorten(value, *remaining / 2)?.map(|(value, bytes)| {
                *remaining -= bytes;
                value
            }));
        }
        if raw.get().len() > *remaining {
            return Err("Stored record metadata exceeds page budget".into());
        }
        *remaining -= raw.get().len();
        return serde_json::from_str(raw.get())
            .map(Some)
            .map_err(|error| error.to_string());
    }
    let mut output = IndexMap::new();
    if !raw.get().trim_start().starts_with('{') {
        return Ok(Some(OrderedValue::Object(output)));
    }
    let fields: IndexMap<String, &RawValue> =
        serde_json::from_str(raw.get()).map_err(|error| error.to_string())?;
    for (key, raw) in fields {
        if let Some(child) = selection.children.get(&key) {
            if let Some(value) = select(raw, child, remaining)? {
                output.insert(key, value);
            }
        }
    }
    Ok(Some(OrderedValue::Object(output)))
}

pub fn project(record: &str, paths: &[Vec<String>], budget: usize) -> Result<Value, String> {
    serde_json::to_value(project_ordered(record, paths, budget)?).map_err(|error| error.to_string())
}

pub(crate) fn project_ordered(
    record: &str,
    paths: &[Vec<String>],
    budget: usize,
) -> Result<OrderedValue, String> {
    let raw: &RawValue = serde_json::from_str(record).map_err(|error| error.to_string())?;
    let mut selection = Selection::default();
    for path in paths {
        selection.include(path);
    }
    let mut remaining = budget;
    let output = select(raw, &selection, &mut remaining)?
        .unwrap_or_else(|| OrderedValue::Object(IndexMap::new()));
    if serde_json::to_vec(&output)
        .map_err(|error| error.to_string())?
        .len()
        > budget
    {
        return Err("Stored record metadata exceeds page budget".into());
    }
    Ok(output)
}

pub fn retain_paths(record: &Value, paths: &[Vec<String>]) -> Value {
    let mut output = serde_json::json!({});
    for path in paths {
        if let Some(value) = path.iter().try_fold(record, |value, key| value.get(key)) {
            insert(&mut output, path, value.clone());
        }
    }
    output
}

fn insert(output: &mut Value, path: &[String], value: Value) {
    let Some((key, rest)) = path.split_first() else {
        *output = value;
        return;
    };
    if !output.is_object() {
        *output = serde_json::json!({});
    }
    insert(&mut output[key], rest, value);
}

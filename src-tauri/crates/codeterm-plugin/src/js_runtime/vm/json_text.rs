//! QuickJS strings may hold lone UTF-16 surrogates. `JSON.stringify` escapes them and
//! serde refuses the whole document, so one cut emoji used to fail an entire call.

use std::borrow::Cow;
use std::collections::BTreeSet;
use std::sync::Mutex;

use super::VmError;

/// `(plugin, method)` pairs already warned about; later repairs log at debug only.
static REPAIRED_CALLS: Mutex<BTreeSet<(String, String)>> = Mutex::new(BTreeSet::new());

/// Decodes one plugin result, repairing lone surrogates instead of failing the call.
pub(super) fn decode_result<R: serde::de::DeserializeOwned>(
    plugin_id: &str,
    method: &str,
    result_json: &str,
) -> Result<R, VmError> {
    let invalid =
        |error: serde_json::Error| VmError::InvalidJson(method.to_string(), error.to_string());
    let error = match serde_json::from_str(result_json) {
        Ok(decoded) => return Ok(decoded),
        Err(error) => error,
    };
    let Cow::Owned(repaired) = repair_lone_surrogates(result_json) else {
        return Err(invalid(error));
    };
    let first = REPAIRED_CALLS
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert((plugin_id.to_owned(), method.to_owned()));
    if first {
        log::warn!("[plugin-vm] plugin '{plugin_id}' `{method}` returned lone UTF-16 surrogates; decoded them as U+FFFD");
    } else {
        log::debug!(
            "[plugin-vm] plugin '{plugin_id}' `{method}` lone UTF-16 surrogates decoded as U+FFFD"
        );
    }
    serde_json::from_str(&repaired).map_err(invalid)
}

/// Replaces every escaped lone surrogate with a `\ufffd` escape; well-formed pairs stay.
pub(super) fn repair_lone_surrogates(json: &str) -> Cow<'_, str> {
    let bytes = json.as_bytes();
    let mut repaired: Option<String> = None;
    let mut copied = 0;
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            at += 1;
            continue;
        }
        if bytes.get(at + 1) != Some(&b'u') {
            at += 2;
            continue;
        }
        let lone = match escaped_unit(bytes, at) {
            Some(0xD800..=0xDBFF) => {
                if matches!(escaped_unit(bytes, at + 6), Some(0xDC00..=0xDFFF)) {
                    at += 12;
                    continue;
                }
                true
            }
            Some(0xDC00..=0xDFFF) => true,
            _ => false,
        };
        if !lone {
            at += 2;
            continue;
        }
        let out = repaired.get_or_insert_with(|| String::with_capacity(json.len()));
        out.push_str(&json[copied..at]);
        out.push_str("\\ufffd");
        at += 6;
        copied = at;
    }
    match repaired {
        None => Cow::Borrowed(json),
        Some(mut out) => {
            out.push_str(&json[copied..]);
            Cow::Owned(out)
        }
    }
}

/// The code unit of a `\uXXXX` escape starting at `at`.
fn escaped_unit(bytes: &[u8], at: usize) -> Option<u16> {
    if bytes.get(at) != Some(&b'\\') || bytes.get(at + 1) != Some(&b'u') {
        return None;
    }
    let digits = bytes.get(at + 2..at + 6)?;
    if !digits.iter().all(u8::is_ascii_hexdigit) {
        return None;
    }
    u16::from_str_radix(std::str::from_utf8(digits).ok()?, 16).ok()
}

#[cfg(test)]
mod tests;

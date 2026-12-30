use codeterm_mesh::cloud_ingress::IngressError;
use serde::Serialize;
use serde_json::Value;
use std::io::{self, Write};

pub(super) fn is_chat_read(command: &Value) -> bool {
    let path = command["path"].as_str().unwrap_or_default();
    let path = path.split('?').next().unwrap_or(path);
    let Some((tab, operation)) = path
        .strip_prefix("/api/tabs/")
        .and_then(|path| path.split_once("/chat-raw/"))
    else {
        return false;
    };
    command["method"]
        .as_str()
        .is_some_and(|method| method.eq_ignore_ascii_case("POST"))
        && !tab.is_empty()
        && !tab.contains('/')
        && matches!(operation, "start" | "resume" | "page" | "backfill")
}

#[derive(Default)]
struct Count(usize);
impl Write for Count {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        Ok(bytes.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
fn size(value: &impl Serialize) -> Result<usize, IngressError> {
    let mut count = Count::default();
    serde_json::to_writer(&mut count, value).map_err(|_| IngressError::InvalidFrame)?;
    Ok(count.0)
}

struct Payload {
    path: String,
    image: bool,
    bytes: usize,
    row_bytes: usize,
}
fn settled(row: &Value) -> bool {
    row["type"] == "user"
        || row["forkCursor"].is_string()
        || row["toolCompletedAtMs"].is_u64()
        || matches!(
            row["toolStatus"].as_str(),
            Some("completed" | "failed" | "error" | "abandoned")
        )
}
fn child(path: &str, key: &str) -> String {
    format!("{path}/{}", key.replace('~', "~0").replace('/', "~1"))
}
fn payloads(value: &Value, path: &str, image: bool, allow_text: bool, found: &mut Vec<Payload>) {
    match value {
        Value::String(text) if text.len() > 4096 && (image || allow_text) => found.push(Payload {
            path: path.into(),
            image,
            bytes: text.len(),
            row_bytes: 0,
        }),
        Value::Array(values) => {
            for (index, value) in values.iter().enumerate() {
                payloads(
                    value,
                    &child(path, &index.to_string()),
                    image,
                    allow_text,
                    found,
                );
            }
        }
        Value::Object(fields) => {
            let image = image
                || matches!(
                    fields.get("type").and_then(Value::as_str),
                    Some("image" | "imageGeneration")
                );
            for (key, value) in fields {
                if (matches!(
                    key.as_str(),
                    "data" | "result" | "b64_json" | "imageData" | "image_base64"
                ) && image)
                    || (key == "url"
                        && value
                            .as_str()
                            .is_some_and(|text| text.starts_with("data:image/")))
                {
                    payloads(value, &child(path, key), true, allow_text, found);
                } else if matches!(key.as_str(), "text" | "content" | "body" | "raw") {
                    payloads(value, &child(path, key), false, allow_text, found);
                } else if value.is_object() || value.is_array() {
                    payloads(value, &child(path, key), false, allow_text, found);
                }
            }
        }
        _ => {}
    }
}
fn rows(value: &Value, path: &str, found: &mut Vec<Payload>) -> Result<(), IngressError> {
    match value {
        Value::Object(fields) => {
            for (key, value) in fields {
                let path = child(path, key);
                if matches!(key.as_str(), "rows" | "upserts") {
                    if let Some(rows) = value.as_array() {
                        for (index, row) in rows.iter().enumerate() {
                            if row["id"].is_string() && row["seq"].is_i64() {
                                let first = found.len();
                                let path = child(&path, &index.to_string());
                                for field in ["imageData", "attachments", "toolRichResult"] {
                                    payloads(
                                        &row[field],
                                        &child(&path, field),
                                        field != "toolRichResult",
                                        settled(row),
                                        found,
                                    );
                                }
                                if settled(row) {
                                    for field in [
                                        "content",
                                        "segments",
                                        "toolResult",
                                        "toolArgs",
                                        "toolInput",
                                    ] {
                                        payloads(
                                            &row[field],
                                            &child(&path, field),
                                            false,
                                            true,
                                            found,
                                        );
                                    }
                                }
                                let row_bytes = size(row)?;
                                for payload in &mut found[first..] {
                                    payload.row_bytes = row_bytes;
                                }
                            }
                        }
                    }
                } else {
                    rows(value, &path, found)?;
                }
            }
        }
        Value::Array(values) => {
            for (index, value) in values.iter().enumerate() {
                rows(value, &child(path, &index.to_string()), found)?;
            }
        }
        _ => {}
    }
    Ok(())
}

pub(super) fn project(bytes: &[u8], limit: usize) -> Result<Vec<u8>, IngressError> {
    if bytes.len() <= limit {
        return Ok(bytes.to_vec());
    }
    let mut reply: Value = serde_json::from_slice(bytes).map_err(|_| IngressError::InvalidFrame)?;
    let mut total = size(&reply)?;
    let mut candidates = Vec::new();
    rows(&reply, "", &mut candidates)?;
    candidates.sort_unstable_by_key(|payload| {
        (
            std::cmp::Reverse(payload.image),
            std::cmp::Reverse(payload.row_bytes),
            std::cmp::Reverse(payload.bytes),
        )
    });
    for candidate in candidates {
        if total <= limit {
            break;
        }
        let value = reply
            .pointer_mut(&candidate.path)
            .ok_or(IngressError::InvalidFrame)?;
        let text = value.as_str().ok_or(IngressError::InvalidFrame)?;
        let before = size(value)?;
        let projected = if candidate.image {
            format!("[image omitted: {} bytes]", text.len())
        } else {
            let prefix: String = text.chars().take(2048).collect();
            format!("{prefix}\n[content truncated: {} bytes total]", text.len())
        };
        *value = Value::String(projected);
        total = total.saturating_sub(before).saturating_add(size(value)?);
    }
    if total > limit {
        return Err(IngressError::InvalidFrame);
    }
    serde_json::to_vec(&reply).map_err(|_| IngressError::InvalidFrame)
}

#[cfg(test)]
mod tests;

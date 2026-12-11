use axum::{
    body::{Bytes, HttpBody},
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::Response,
};
use base64::Engine;
use serde::Serialize;

pub(crate) use super::paths::classify_channel_path;

pub(crate) fn valid_mux_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "reason", rename_all = "lowercase")]
pub(crate) enum ChannelEnd {
    Eof,
    Error { message: String },
    Capacity { bytes: usize },
}

fn encode(value: impl Serialize) -> Bytes {
    Bytes::from(format!(
        "data: {}\n\n",
        serde_json::to_string(&value).unwrap_or_default()
    ))
}

pub(crate) fn encode_response_head(channel: &str, response: &Response) -> Bytes {
    let mut headers = response.headers().clone();
    if let Some(bytes) = response.body().size_hint().exact() {
        headers.insert(header::CONTENT_LENGTH, HeaderValue::from(bytes));
    }
    encode_head(channel, response.status(), &headers)
}

pub(crate) fn encode_head(channel: &str, status: StatusCode, headers: &HeaderMap) -> Bytes {
    let nominated = headers
        .get("connection")
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(',')
        .map(|name| name.trim().to_ascii_lowercase())
        .collect::<Vec<_>>();
    let filtered = headers
        .iter()
        .filter_map(|(name, value)| {
            if matches!(
                name.as_str(),
                "connection"
                    | "keep-alive"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "set-cookie"
                    | "authorization"
            ) || nominated.iter().any(|key| key == name.as_str())
            {
                return None;
            }
            let value = value.to_str().ok()?;
            Some((name.as_str(), value))
        })
        .collect::<Vec<_>>();
    encode(
        serde_json::json!({"channel":channel,"open":true,"status":status.as_u16(),"headers":filtered,"content_type":headers.get("content-type").and_then(|v|v.to_str().ok())}),
    )
}

/// A non-zero `credit` is the payload cost the client acknowledges through the credit route.
pub(crate) fn encode_chunk(channel: &str, bytes: &[u8], text: bool, credit: u64) -> Bytes {
    let mut frame = match std::str::from_utf8(bytes) {
        Ok(chunk) if text => serde_json::json!({"channel":channel,"chunk":chunk,"enc":"utf8"}),
        _ => {
            serde_json::json!({"channel":channel,"chunk":base64::engine::general_purpose::STANDARD.encode(bytes),"enc":"base64"})
        }
    };
    if credit > 0 {
        frame["credit"] = serde_json::Value::from(credit);
    }
    encode(frame)
}

/// An `application/json` response whose declared length fits one chunk frame.
pub(crate) fn fits_one_json_frame(response: &Response, cap: usize) -> bool {
    let json = response
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|essence| essence.trim().eq_ignore_ascii_case("application/json"));
    json && response
        .body()
        .size_hint()
        .exact()
        .is_some_and(|len| len <= cap as u64)
}

/// A complete JSON body as one frame value, so the client parses it once. `None` when the
/// bytes are not one JSON value or carry line breaks the SSE carrier cannot frame.
pub(crate) fn encode_json(channel: &str, bytes: &[u8], credit: u64) -> Option<Bytes> {
    #[derive(Serialize)]
    struct JsonFrame<'a> {
        channel: &'a str,
        json: &'a serde_json::value::RawValue,
        #[serde(skip_serializing_if = "is_zero")]
        credit: u64,
    }
    fn is_zero(credit: &u64) -> bool {
        *credit == 0
    }
    if bytes.iter().any(|byte| matches!(byte, b'\n' | b'\r')) {
        return None;
    }
    let json = serde_json::from_slice(bytes).ok()?;
    Some(encode(JsonFrame {
        channel,
        json,
        credit,
    }))
}

pub(crate) fn encode_end(channel: &str, end: &ChannelEnd) -> Bytes {
    encode(serde_json::json!({"channel":channel,"end":end}))
}

pub(crate) fn unwrap_sse_json(bytes: Bytes) -> Option<Bytes> {
    if bytes.len() >= 8 && bytes.starts_with(b"data: ") && bytes.ends_with(b"\n\n") {
        Some(bytes.slice(6..bytes.len() - 2))
    } else {
        None
    }
}

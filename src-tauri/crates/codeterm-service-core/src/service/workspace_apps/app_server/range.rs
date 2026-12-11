//! HTTP `Range` parsing for static app files.

use axum::{
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ByteRange {
    pub(super) start: u64,
    pub(super) end: u64,
    pub(super) partial: bool,
}

fn parse_byte_range(value: Option<&str>, size: u64) -> Result<ByteRange, ()> {
    let Some(value) = value else {
        return Ok(ByteRange {
            start: 0,
            end: size.saturating_sub(1),
            partial: false,
        });
    };
    if size == 0 || value.len() > 128 {
        return Err(());
    }
    let value = value.strip_prefix("bytes=").ok_or(())?;
    if value.contains(',') {
        return Err(());
    }
    let (start_str, end_str) = value.split_once('-').ok_or(())?;
    let parse_num = |text: &str| {
        if !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit()) {
            text.parse::<u64>().map_err(|_| ())
        } else {
            Err(())
        }
    };
    let (start, end) = if start_str.is_empty() {
        let suffix = parse_num(end_str)?;
        if suffix == 0 {
            return Err(());
        }
        (size.saturating_sub(suffix), size - 1)
    } else {
        let start = parse_num(start_str)?;
        let end = if end_str.is_empty() {
            size - 1
        } else {
            parse_num(end_str)?.min(size - 1)
        };
        (start, end)
    };
    if start > end || start >= size {
        return Err(());
    }
    Ok(ByteRange {
        start,
        end,
        partial: true,
    })
}

pub(super) fn extract_range(headers: &HeaderMap, size: u64) -> Result<ByteRange, ()> {
    let ranges: Vec<_> = headers.get_all(header::RANGE).iter().collect();
    if ranges.len() > 1 {
        return Err(());
    }
    let header_str = ranges
        .first()
        .map(|val| val.to_str().map_err(|_| ()))
        .transpose()?;
    parse_byte_range(header_str, size)
}

pub(super) fn range_not_satisfiable(size: u64) -> Response {
    let mut response = StatusCode::RANGE_NOT_SATISFIABLE.into_response();
    let headers = response.headers_mut();
    if let Ok(val) = HeaderValue::from_str(&format!("bytes */{size}")) {
        headers.insert(header::CONTENT_RANGE, val);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    response
}
